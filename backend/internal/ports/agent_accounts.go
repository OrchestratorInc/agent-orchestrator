package ports

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Agent account errors the API maps to client responses.
var (
	ErrAgentAccountUnknown          = errors.New("agent account not found")
	ErrAgentAccountProviderMismatch = errors.New("the account belongs to another provider")
	ErrAgentAccountSignedOut        = errors.New("the account's config folder is not signed in")
	ErrAgentAccountLoginUnknown     = errors.New("agent account sign-in not found")
	ErrAgentAccountDeviceFixed      = errors.New("the computer's own login cannot be removed here")
	ErrAgentAccountUnchanged        = errors.New("the session already uses this account")
	ErrAgentAccountAgentRunning     = errors.New("the session already runs this account's agent")
	ErrAgentAccountChanged          = errors.New("the session's account changed since this turn")
	ErrAgentAccountUnshared         = errors.New("the account's folder cannot link to this computer's history")
	ErrAgentAccountInUse            = errors.New("an agent that uses the account could not be stopped")
	ErrAgentAccountDefaultUnusable  = errors.New("the default account is signed out or now holds another login")
	ErrAgentAccountColorInvalid     = errors.New("the account color is not in the palette")
	ErrAgentAccountColorTaken       = errors.New("another account of the provider already uses that color")
)

// ErrAgentAccountLimitsUnverified marks a conflicting usage report for an unchanged login.
var ErrAgentAccountLimitsUnverified = errors.Errorf("usage does not match the saved login: %w", ErrAgentAccountChanged)

// AgentAccountDefaultUnusableError is ErrAgentAccountDefaultUnusable for one
// provider's default account. OtherLogin: its folder holds another login,
// rather than none.
type AgentAccountDefaultUnusableError struct {
	Provider   domain.AgentAccountProvider
	AccountID  string
	OtherLogin bool
}

// Error is ErrAgentAccountDefaultUnusable's message.
func (e *AgentAccountDefaultUnusableError) Error() string {
	return ErrAgentAccountDefaultUnusable.Error()
}

// Is matches ErrAgentAccountDefaultUnusable.
func (e *AgentAccountDefaultUnusableError) Is(target error) bool {
	return target == ErrAgentAccountDefaultUnusable
}

// ErrAgentAccountImportPinned refuses a move of an imported conversation whose
// agent resumes in the import's own folder, which names the login it runs on.
var ErrAgentAccountImportPinned = errors.New("the imported conversation resumes in its own folder, not the account's")

// ErrAgentAccountRenewalPending skips a check of a stored login whose access
// token expired and is renewed by the agent's next run. The login is still
// signed in; asking the CLI would try the renewal itself.
var ErrAgentAccountRenewalPending = errors.New("the saved login token expired")

// Account kind and sign-in method errors the API maps to client responses.
var (
	ErrAgentAccountKeyRejected       = errors.New("the provider rejected the key or token")
	ErrAgentAccountKeyUnchecked      = errors.New("the provider could not be reached to check the API key")
	ErrAgentAccountKindMismatch      = errors.New("the account's kind does not support this")
	ErrAgentAccountNoLimits          = errors.New("a per-token account has no usage limits")
	ErrAgentAccountMethodInvalid     = errors.New("the sign-in method cannot add an account of this provider")
	ErrAgentAccountSignInUnavailable = errors.New("the in-app sign-in is unavailable")
)

// ErrAgentAccountNeedsDeveloperMode joins ErrAgentAccountUnshared when Windows
// refused the link because its Developer Mode is off.
var ErrAgentAccountNeedsDeveloperMode = errors.New("the account's links need Windows Developer Mode")

// Errors a limits read reports by problem kind.
var (
	ErrAgentAccountSignInExpired = errors.New("the saved sign-in has expired")
	ErrAgentAccountNoAccess      = errors.New("the account does not report plan limits")
	ErrAgentAccountCLIOutdated   = errors.New("the installed CLI is too old to report plan limits")
)

// AgentAccountProviderCLI reads and prepares one provider's CLI config
// folders. home is empty for the computer's own folder. Implementations ask the
// CLI itself; none of them reads a token.
type AgentAccountProviderCLI interface {
	Provider() domain.AgentAccountProvider
	// Identity reports who home is signed in to.
	Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error)
	// Limits reports the subscription limits of the account signed in to home.
	Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error)
	// LoginArgv is the command that signs home in, run in a terminal with LaunchEnv(home).
	LoginArgv(ctx context.Context) ([]string, error)
	// Logout signs home out through the CLI.
	Logout(ctx context.Context, home string) error
	// Prepare links home to the computer's own folder so a conversation started
	// under one account resumes under another, and the user's skills, MCP servers
	// and settings follow the account. It is safe to run before every launch.
	Prepare(home string) error
	// LaunchEnv is the environment that makes the CLI use home.
	LaunchEnv(home string) map[string]string
}

// AgentAccountProbe holds identity and limits returned by one CLI probe.
type AgentAccountProbe struct {
	Identity    domain.AgentAccountIdentityCheck
	IdentityErr error
	Limits      *domain.AgentAccountLimits
	LimitsErr   error
}

// AgentAccountCombinedReader is an optional interface implemented by providers
// whose CLI returns sign-in status and usage limits in a single command (so a
// refresh does not launch the CLI twice).
type AgentAccountCombinedReader interface {
	ReadAccount(ctx context.Context, home string) AgentAccountProbe
}

// AgentAccountCheckedCombinedReader checks identity before reading activity.
type AgentAccountCheckedCombinedReader interface {
	AgentAccountCombinedReader
	ReadAccountChecked(ctx context.Context, home string, acceptIdentity func(domain.AgentAccountIdentityCheck) bool) AgentAccountProbe
}

// AgentAccountStore persists accounts, the default per provider, and which
// account each session uses.
type AgentAccountStore interface {
	ListAgentAccounts(ctx context.Context) ([]domain.AgentAccount, error)
	CreateAgentAccount(ctx context.Context, account domain.AgentAccount) error
	// UpdateAgentAccountKeyHint records the last characters of an API key or
	// setup token account's new credential; ErrAgentAccountUnknown otherwise.
	UpdateAgentAccountKeyHint(ctx context.Context, id, hint string) error
	// UpdateAgentAccountIdentity sets the account's name and color (empty color
	// clears it); ErrAgentAccountUnknown when no account has the id.
	UpdateAgentAccountIdentity(ctx context.Context, id, name, color string) error
	// ListDeviceAgentAccountIdentities returns the saved name and color of each
	// "This computer" account, which has no saved account row, by account id.
	ListDeviceAgentAccountIdentities(ctx context.Context) (map[string]domain.AgentAccountLabel, error)
	// SetDeviceAgentAccountIdentity saves a "This computer" account's name and
	// color (empty color clears it).
	SetDeviceAgentAccountIdentity(ctx context.Context, id, name, color string) error
	DeleteAgentAccount(ctx context.Context, id string) error
	GetAgentAccountDefault(ctx context.Context, provider domain.AgentAccountProvider) (string, bool, error)
	SetAgentAccountDefault(ctx context.Context, provider domain.AgentAccountProvider, accountID string) error
	// BindSessionAgentAccount records that the session uses accountID for the
	// provider from now on. Earlier bindings are kept for usage attribution.
	BindSessionAgentAccount(ctx context.Context, sessionID domain.SessionID, provider domain.AgentAccountProvider, accountID string, at time.Time) error
	GetSessionAgentAccount(ctx context.Context, sessionID domain.SessionID, provider domain.AgentAccountProvider) (string, bool, error)
	RunningAgentAccounts(ctx context.Context) (map[string]bool, error)
	// AgentAccountUsageSince sums each account's model usage since the time,
	// attributing every usage event to the account its session used then.
	AgentAccountUsageSince(ctx context.Context, since time.Time) ([]domain.AgentAccountUsage, error)
}

// AgentLimitReadingStore keeps the recent history of account limit readings.
type AgentLimitReadingStore interface {
	RecordAgentLimitReadings(ctx context.Context, readings []domain.AgentLimitReading) error
	ListAgentLimitReadings(ctx context.Context, since time.Time) ([]domain.AgentLimitReading, error)
	LimitHistoryEnabled(ctx context.Context) bool
}

// AgentAccountLaunchEnv gives Session Manager the account environment of a
// session's agent launch.
type AgentAccountLaunchEnv interface {
	// SessionLaunchEnv returns the variables that run each provider's CLI under
	// the session's account, binding the provider's default first when the
	// session has none yet. A provider whose accounts serve only its own
	// harness (Antigravity) is left out unless harness is that one; an empty
	// harness is no session's agent.
	SessionLaunchEnv(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness) (map[string]string, error)
	// SessionLaunchEnvWith is SessionLaunchEnv with accountID in place of the
	// session's account for its provider. It binds nothing.
	SessionLaunchEnvWith(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness, accountID string) (map[string]string, error)
	// BindSession pins the session to accountID, or to the provider's default
	// when accountID is empty.
	BindSession(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness, accountID string) error
	// CommitSession records that the session now uses accountID, with no
	// sign-in probe: a move calls it once its agent already runs there.
	CommitSession(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness, accountID string) error
	// SessionAccountID is the account the session uses for harness's provider,
	// or "" when the harness has no accounts.
	SessionAccountID(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness) (string, error)
	// ValidateAccount checks that accountID can run harness now: it is of the
	// harness's provider and signed in as the login it was added with.
	ValidateAccount(ctx context.Context, harness domain.AgentHarness, accountID string) error
}

// AgentAccountFolder is an account folder a CLI's own sign-in runs in. The
// account catalog describes it from the configured provider, so the sign-in
// needs no provider knowledge of its own.
type AgentAccountFolder struct {
	// Env is the folder's launch environment.
	Env map[string]string
	// Args name the folder on the CLI's command line, for a CLI that reads it
	// only there.
	Args []string
	// SignedIn reports whether the folder holds a sign-in. The CLI's own auth
	// check reads the computer's login, not the folder's.
	SignedIn func(context.Context) bool
}

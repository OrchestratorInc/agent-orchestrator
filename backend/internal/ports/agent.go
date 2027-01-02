package ports

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

var (
	// ErrTerminalMessageNotReady refuses a paste into native decisions or drafts.
	ErrTerminalMessageNotReady = errors.New("terminal composer is not ready for a message")
	// ErrUnsupportedEffort reports a value the selected model did not advertise.
	ErrUnsupportedEffort = errors.New("unsupported model effort")
	// ErrModelCapabilitiesUnavailable reports tuning that cannot be validated safely.
	ErrModelCapabilitiesUnavailable = errors.New("model capabilities unavailable")
	// ErrAgentAuthRequired means a launch-fresh provider check rejected the
	// credential selected by the session's cwd and environment.
	ErrAgentAuthRequired = errors.New("agent requires authentication")
	// ErrNativeHistoryUnavailable means an interactive native restorer has no
	// saved conversation yet; ordinary restore may launch fresh in its workspace.
	ErrNativeHistoryUnavailable = errors.New("agent native history unavailable")
	// ErrAgentVersionTooOld means the provider rejected the selected model
	// because the installed agent CLI predates it; updating the CLI fixes it.
	ErrAgentVersionTooOld = errors.New("agent CLI is too old for the selected model")
	// ErrStandingInstructionsUnsupported means the session carries AO's private standing instructions but the harness has no qualified native channel for them.
	ErrStandingInstructionsUnsupported = errors.New("agent has no private channel for standing instructions")
	// ErrModelEffortProbeUnavailable means the agent cannot probe one model's
	// advertised reasoning levels (for example a harness without an ACP probe).
	ErrModelEffortProbeUnavailable = errors.New("model effort probe unavailable")
)

// ErrAgentBinaryNotFound is returned by agent adapters when neither PATH nor
// any well-known install location holds the agent's binary. The session
// manager surfaces this BEFORE creating the runtime so a missing CLI doesn't
// silently launch into an empty pane that the reaper later mistakes
// for a live session.
var ErrAgentBinaryNotFound = errors.New("agent: binary not found on PATH")

// ErrAgentBinaryIdentityUnknown is returned by a startup-only presence check
// when a name-matching executable exists but the adapter's identity probe has
// not confirmed it. It is deliberately distinct from ErrAgentBinaryNotFound:
// callers must not present an unverified name-only match as installed.
var ErrAgentBinaryIdentityUnknown = errors.New("agent: binary identity unknown")

// AgentVersionUnsupportedError reports an installed agent CLI older than the
// first release its adapter supports. It is a completed check, not a failed one.
type AgentVersionUnsupportedError struct {
	Harness   domain.AgentHarness
	Installed string
	Minimum   string
}

func (e *AgentVersionUnsupportedError) Error() string {
	return fmt.Sprintf("%s: CLI %s or newer is required, found %s", e.Harness, e.Minimum, e.Installed)
}

// ErrAgentModelDiscoverySignInRequired is returned by model discovery when the
// agent's model-list command would start an interactive sign-in because the
// CLI is not confirmed as signed in. It is not a discovery failure: callers
// keep the last catalog and retry once the agent reports a login.
var ErrAgentModelDiscoverySignInRequired = errors.New("agent: sign-in required to list models")

// ErrAgentModelDiscoveryCredentialRejected marks a discovery failure caused by
// the provider definitively rejecting the agent's credential. The catalog
// service reports it as an auth problem so clients can offer a login instead
// of a raw provider error.
var ErrAgentModelDiscoveryCredentialRejected = errors.New("agent: credential rejected while listing models")

// ErrAgentModelDiscoveryCredentialExpired marks a discovery failure caused by
// a stored login whose access token expired while a refresh token remains.
// The agent CLI renews such a login on its next run; it is not a sign-out.
var ErrAgentModelDiscoveryCredentialExpired = errors.New("agent: stored login expired while listing models")

// ErrAgentModelDiscoveryNoListing marks a provider that answered but offers no
// model listing: a gateway that serves requests without a models endpoint
// (HTTP 404 or 405), or one that lists none. A model the user configured for
// that provider is then the only model it is known to serve.
var ErrAgentModelDiscoveryNoListing = errors.New("agent: provider does not list its models")

// ErrAgentModelConfigurationMissing marks a discovery that found no model
// configuration for an agent that reads its models from config files. It is
// setup state, not a transient failure: nothing changes it but the user.
var ErrAgentModelConfigurationMissing = errors.New("model configuration was not found")

// AgentAuthStatus describes the result of a short local auth probe for an
// installed agent. It is advisory only: credentials, quota, selected model
// availability, or CLI state can still fail at session spawn/model-call time.
type AgentAuthStatus string

const (
	// AgentAuthStatusAuthorized means the local auth probe recently passed.
	// It does not guarantee that a later spawn or model call will succeed.
	AgentAuthStatusAuthorized AgentAuthStatus = "authorized"
	// AgentAuthStatusUnauthorized means the agent is installed but its local
	// auth probe reported missing or invalid authentication.
	AgentAuthStatusUnauthorized AgentAuthStatus = "unauthorized"
	// AgentAuthStatusUnknown means the daemon could not determine auth status.
	AgentAuthStatusUnknown AgentAuthStatus = "unknown"
	// AgentAuthStatusConfigured means a credential is present locally but no
	// check has proven it valid. Presence is not validity: a key can be
	// revoked, downgraded, or rate-limited with no change on disk, so only a
	// provider round-trip may report AgentAuthStatusAuthorized. Local evidence
	// (a config file, an env var, or a CLI that reports loggedIn) reports
	// configured instead, and must never render as a ready state.
	AgentAuthStatusConfigured AgentAuthStatus = "configured"
)

// HasCredential reports whether a check found a credential, verified or only
// configured.
func (s AgentAuthStatus) HasCredential() bool {
	return s == AgentAuthStatusAuthorized || s == AgentAuthStatusConfigured
}

// AuthEvidence collects what an authentication check relied on, so readiness
// can say why a harness reads as signed in. Adapters record through
// RecordAuthEvidence; without a collector in the context it does nothing.
type AuthEvidence struct {
	mu          sync.Mutex
	identity    domain.AgentAccountIdentity
	diagnostics []domain.AgentAuthDiagnostic
}

type authEvidenceKey struct{}

// WithAuthEvidence returns a context that collects authentication evidence.
func WithAuthEvidence(ctx context.Context) (context.Context, *AuthEvidence) {
	evidence := &AuthEvidence{}
	return context.WithValue(ctx, authEvidenceKey{}, evidence), evidence
}

// RecordAuthEvidence records what made a check succeed. A later record
// replaces an earlier one, so adapters record at the point they decide.
func RecordAuthEvidence(ctx context.Context, identity domain.AgentAccountIdentity) {
	evidence, ok := ctx.Value(authEvidenceKey{}).(*AuthEvidence)
	if !ok || evidence == nil {
		return
	}
	evidence.mu.Lock()
	evidence.identity = identity
	evidence.mu.Unlock()
}

// AddAuthEvidence fills fields the recorded evidence leaves empty, such as
// an email learned after the deciding file or variable was recorded.
func AddAuthEvidence(ctx context.Context, identity domain.AgentAccountIdentity) {
	evidence, ok := ctx.Value(authEvidenceKey{}).(*AuthEvidence)
	if !ok || evidence == nil {
		return
	}
	evidence.mu.Lock()
	evidence.identity = evidence.identity.Merge(identity)
	evidence.mu.Unlock()
}

// Identity returns the recorded evidence.
func (e *AuthEvidence) Identity() domain.AgentAccountIdentity {
	if e == nil {
		return domain.AgentAccountIdentity{}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.identity
}

type authEnvironmentKey struct{}

// WithAuthEnvironment returns a context whose authentication checks see
// overrides on top of AO's own environment, as the harness's sessions do: AO
// exports every saved provider key to itself, but holds back from a harness a
// key that would replace its own sign-in. An empty value reads as unset.
func WithAuthEnvironment(ctx context.Context, overrides map[string]string) context.Context {
	if len(overrides) == 0 {
		return ctx
	}
	return context.WithValue(ctx, authEnvironmentKey{}, overrides)
}

// AuthEnvironmentOverride reports the value an authentication check must use
// for name instead of AO's environment, if the context carries one.
func AuthEnvironmentOverride(ctx context.Context, name string) (string, bool) {
	overrides, _ := ctx.Value(authEnvironmentKey{}).(map[string]string)
	value, ok := overrides[name]
	return value, ok
}

// AuthEnvironmentOverrides returns every override the context carries.
func AuthEnvironmentOverrides(ctx context.Context) map[string]string {
	overrides, _ := ctx.Value(authEnvironmentKey{}).(map[string]string)
	return overrides
}

// RecordAuthDiagnostic retains an adapter-authored check outcome, including
// unsuccessful attempts. Never pass raw errors, credential values or CLI output.
func RecordAuthDiagnostic(ctx context.Context, diagnostic domain.AgentAuthDiagnostic) {
	evidence, ok := ctx.Value(authEvidenceKey{}).(*AuthEvidence)
	if !ok || evidence == nil {
		return
	}
	evidence.mu.Lock()
	defer evidence.mu.Unlock()
	if len(evidence.diagnostics) < 64 {
		evidence.diagnostics = append(evidence.diagnostics, diagnostic)
	}
}

// Diagnostics returns an independent snapshot of the recorded check outcomes.
func (e *AuthEvidence) Diagnostics() []domain.AgentAuthDiagnostic {
	if e == nil {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]domain.AgentAuthDiagnostic(nil), e.diagnostics...)
}

// AgentAuthDiagnosticsChecker adds the signed-in account and evidence from the
// same check as the verdict, so neither needs a second probe.
type AgentAuthDiagnosticsChecker interface {
	AuthStatusWithDiagnostics(context.Context) (AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error)
}

// AgentRuntimeAuthChecker checks sign-in with the credentials AO adds when it
// launches a session from dataDir (such as a login AO saved itself), so a
// readiness or switch check agrees with what that session would actually use.
type AgentRuntimeAuthChecker interface {
	AuthStatusForRuntime(ctx context.Context, dataDir string) (AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error)
}

// AgentRuntimeCredentialEnv reports the credential environment AO adds when it
// launches a local session from dataDir (such as a login AO saved itself), so
// work done outside a session, like model discovery or the computer's account
// check, sees the same credential. base is the environment that work already
// has over the daemon's own (the keys AO holds back from the harness), and the
// credential is chosen against it as a session launch chooses it. It returns
// base plus that credential, or nil when both are empty. base is not mutated.
type AgentRuntimeCredentialEnv interface {
	RuntimeCredentialEnv(dataDir string, base map[string]string) map[string]string
}

// AgentAuthCacheInvalidator is implemented by an adapter that remembers what its
// own authentication checks found, so a recheck after a login sees the login
// instead of the answer from before it.
type AgentAuthCacheInvalidator interface {
	InvalidateAuthCache()
}

// Agent is the contract every CLI coding agent adapter (claude-code, codex, …)
// must satisfy. It supplies the argv and process configuration the Session
// Manager needs to launch, restore, and read back a native agent session.
type Agent interface {
	// GetConfigSpec describes the agent-specific config keys AO can
	// expose to users in the AO config.
	GetConfigSpec(ctx context.Context) (ConfigSpec, error)

	// GetLaunchCommand builds the argv AO should run to start this agent.
	GetLaunchCommand(ctx context.Context, cfg LaunchConfig) (cmd []string, err error)

	// GetPromptDeliveryStrategy tells AO whether the prompt is included in
	// the launch command or must be sent after the agent process starts.
	GetPromptDeliveryStrategy(ctx context.Context, cfg LaunchConfig) (PromptDeliveryStrategy, error)

	// GetAgentHooks installs or merges AO hooks into the agent's
	// native workspace-local hook config. It must preserve user-defined hooks.
	GetAgentHooks(ctx context.Context, cfg WorkspaceHookConfig) error

	// GetRestoreCommand builds an argv that continues an existing native agent
	// session. ok=false means no existing native session can be continued.
	GetRestoreCommand(ctx context.Context, cfg RestoreConfig) (cmd []string, ok bool, err error)

	// SessionInfo reads agent-owned session metadata such as native session id,
	// display title, or summary. ok=false means no info is available.
	SessionInfo(ctx context.Context, session SessionRef) (info SessionInfo, ok bool, err error)
}

// AgentNativeRestoreCommand is an optional refinement for adapters that can
// recover a different native session ID while building a restore command.
// When ok is true, sessionID is the exact identity selected by cmd. The manager
// uses it for native history validation instead of the potentially stale stored ID.
// Implementations must return the command and identity from the same lookup.
type AgentNativeRestoreCommand interface {
	GetRestoreCommandWithSessionID(ctx context.Context, cfg RestoreConfig) (cmd []string, sessionID string, ok bool, err error)
}

// AgentAuthChecker is the optional capability for adapters whose native CLI has
// a cheap local authentication status probe.
type AgentAuthChecker interface {
	AuthStatus(ctx context.Context) (AgentAuthStatus, error)
}

// AgentLaunchAuthValidator is the optional launch gate for adapters whose
// credential source depends on the project cwd or environment. Implementations
// must perform a fresh provider check instead of trusting display/readiness
// caches; unknown or uncheckable credentials remain advisory.
type AgentLaunchAuthValidator interface {
	ValidateLaunchAuth(ctx context.Context, workingDir string, env map[string]string) (AgentAuthStatus, error)
}

// AgentSkillRequest describes the session an agent's skills are asked about.
type AgentSkillRequest struct {
	WorkspacePath string
	Env           map[string]string
	// Chat is true for a chat session, false for a terminal one.
	Chat bool
}

// AgentSkillSupport is how an agent finds the user's skills.
type AgentSkillSupport struct {
	// Native are the folders of user skills the agent loads itself, whatever
	// its workspace.
	Native []string
	// Layout is where the agent looks for skills in a directory its adapter
	// adds to one session, as a skillbridge layout. Empty means the adapter
	// adds none, and the session is pointed at a list of skills instead.
	Layout string
}

// AgentSkillSource is the optional capability of an adapter that knows where
// its agent finds skills.
type AgentSkillSource interface {
	SkillSupport(context.Context, AgentSkillRequest) AgentSkillSupport
}

// AgentBinaryResolver is the optional capability adapters expose when their
// binary can be checked without constructing a real session launch command.
type AgentBinaryResolver interface {
	ResolveBinary(ctx context.Context) (path string, err error)
}

// AgentRuntimeLaunchEnv augments a terminal launch after its generation has
// been assigned. Native reporters can then carry that generation in their
// own protocol identity. Implementations only modify the supplied environment.
type AgentRuntimeLaunchEnv interface {
	AugmentRuntimeLaunchEnv(env map[string]string, dataDir string, sessionID domain.SessionID, launchID string)
}

// AgentTerminalVersionRefresher opts a terminal adapter into unattended upgrades.
// GetRestoreCommand must name the exact captured conversation, preserve its
// model/provider, instructions and permission options, and never silently fall
// back to a fresh conversation when that identity cannot be resumed. This is
// independent of TUI/Chat handoff support. Absence means not audited for refresh.
type AgentTerminalVersionRefresher interface {
	SupportsTerminalVersionRefresh() bool
}

// AgentNativeSessionResolver is an optional capability for adapters whose
// lifecycle protocol reports a process-local correlation id rather than the
// durable conversation id accepted by their resume command.
type AgentNativeSessionResolver interface {
	ResolveNativeSessionID(ctx context.Context, cfg NativeSessionResolveConfig) (sessionID string, ok bool, err error)
}

// AgentTerminalReplyReader is an optional capability for a Terminal UI harness
// whose Stop hook omits the turn's reply. The daemon reads the reply from the
// adapter's native history when a stop arrives without one, so the hook CLI
// never opens agent storage itself. It returns "" when no reply is available.
type AgentTerminalReplyReader interface {
	TerminalTurnReply(ctx context.Context, cfg TerminalReplyConfig) string
}

// TerminalReplyConfig locates one AO session's adapter-owned native history.
// NativeSessionID is the hook's native thread, or "" when it reported none.
type TerminalReplyConfig struct {
	DataDir         string
	SessionID       domain.SessionID
	NativeSessionID string
}

// NativeSessionResolveConfig identifies one supervised agent launch. DataDir
// and the two AO ids locate adapter-owned launch metadata without trusting a
// provider-supplied path.
type NativeSessionResolveConfig struct {
	DataDir   string
	SessionID domain.SessionID
	LaunchID  string
	// Env is the session's runtime environment, as the runtime layers it over
	// the daemon's for the agent process, for adapters whose lookup runs the
	// agent CLI against a store that project-level settings or credentials
	// select. nil means the caller has none.
	Env map[string]string
}

// AgentBinaryResolutionInvalidator is an optional capability for adapters that
// cache the executable path. Install and reinstall flows use it to make the
// next readiness, model-discovery, or launch operation resolve the current
// local installation again.
type AgentBinaryResolutionInvalidator interface {
	InvalidateBinaryResolution()
}

// AgentBinaryPresenceResolver is an optional startup-only refinement for an
// adapter whose normal binary resolution performs additional validation. It
// must only inspect local executable paths; it must not start the agent CLI.
// AO uses it for the first-render prerequisite gate. Identity-sensitive
// adapters may return ErrAgentBinaryIdentityUnknown when existence alone is
// insufficient; that result remains unknown until a normal identity probe.
type AgentBinaryPresenceResolver interface {
	ResolveBinaryPresence(ctx context.Context) (path string, err error)
}

// AgentReadinessProvider is the daemon-owned coordination boundary used by
// launch and policy consumers. Implementations coalesce native checks and keep
// the resulting snapshots in memory.
type AgentReadinessProvider interface {
	EnsureAgentReadiness(ctx context.Context, agentID string, purpose domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, error)
	InvalidateAgentInstallation(agentID string)
	InvalidateAgentAuthentication(agentID string)
	RecheckAgent(agentID string)
}

// SavedOpenCode is the agent a saved choice starts: OpenCode 2 for a saved OpenCode 1 once OpenCode 2 is known to be installed.
func SavedOpenCode(ctx context.Context, readiness AgentReadinessProvider, saved domain.AgentHarness) domain.AgentHarness {
	if readiness == nil || saved != domain.HarnessOpenCode {
		return saved
	}
	v2, err := readiness.EnsureAgentReadiness(ctx, string(domain.HarnessOpenCodeV2), domain.AgentReadinessPurposeLaunch)
	if err != nil || v2.Installation.State != domain.AgentInstallationInstalled {
		return saved
	}
	return domain.AgentHarness(v2.ID)
}

// AgentNativeSessionTerminator is an optional adapter capability used before
// AO destroys a terminal runtime or worktree whose agent may keep running in a
// detached native process. Implementations must affect only the supplied
// session and leave its transcript resumable.
type AgentNativeSessionTerminator interface {
	TerminateNativeSession(ctx context.Context, session SessionRef) error
}

// AgentInterfaceHandoff is an OPTIONAL capability for a TUI adapter whose
// native resume identity is also understood by its structured Chat driver.
// Merely supporting GetRestoreCommand is not enough: some harnesses expose a
// different identifier through their TUI and protocol surfaces.
type AgentInterfaceHandoff interface {
	NativeConversationID(
		ctx context.Context,
		session SessionRef,
		currentMode domain.SessionMode,
		providerConversationID string,
	) (id string, ok bool, err error)
}

// AgentInterfaceHandoffHistoryProbe is an OPTIONAL refinement for adapters
// that reserve a native conversation id before the provider has persisted any
// history. A missing history record means an interface transition may safely
// start the target fresh: there is no provider context to carry. Without this
// capability, Session Manager conservatively treats every declared id as an
// existing conversation and requires a native resume.
type AgentInterfaceHandoffHistoryProbe interface {
	NativeConversationExists(
		ctx context.Context,
		session SessionRef,
		nativeConversationID string,
		env map[string]string,
	) (bool, error)
}

// AgentProcessConversationReader is an OPTIONAL capability for agents a user
// starts by hand in a shell terminal: it names the native conversation a
// running agent process is in, so the shell can resume exactly that one after
// the app restarts. pid leads the agent's foreground process group. ok=false
// when the process does not say.
type AgentProcessConversationReader interface {
	ProcessConversationID(ctx context.Context, pid int) (id string, ok bool, err error)
}

// AgentInterfaceHandoffStorageBridge is an OPTIONAL capability for adapters
// whose native conversation files live in interface-specific storage roots.
// Session Manager calls it only after the source controller is stopped.
type AgentInterfaceHandoffStorageBridge interface {
	PrepareInterfaceHandoffStorage(
		ctx context.Context,
		session SessionRef,
		from, to domain.SessionMode,
		nativeConversationID string,
		env map[string]string,
	) error
}

// ModelSelectionMode tells clients how to render an agent's model control.
type ModelSelectionMode string

const (
	// ModelSelectionCatalog renders a model list reported by the selected agent.
	ModelSelectionCatalog ModelSelectionMode = "catalog"
	// ModelSelectionText renders a free-form model id input.
	ModelSelectionText ModelSelectionMode = "text"
	// ModelSelectionModeList renders an agent-owned mode list rather than model ids.
	ModelSelectionModeList ModelSelectionMode = "mode"
)

// CustomModelEntryMode tells clients how an agent handles models that are not
// present in its current catalog.
type CustomModelEntryMode string

const (
	// CustomModelEntryNone means the agent only accepts its reported choices.
	CustomModelEntryNone CustomModelEntryMode = "none"
	// CustomModelEntryDirect means AO may pass a user-entered model id directly.
	CustomModelEntryDirect CustomModelEntryMode = "direct"
	// CustomModelEntryConfigured means custom models must first be configured in
	// the agent and then discovered by AO as ordinary catalog entries.
	CustomModelEntryConfigured CustomModelEntryMode = "configured"
)

// AgentModelInfo is one model or mode that an adapter reports as selectable.
type AgentModelInfo struct {
	// ContextWindow and Inputs are populated only from provider catalog metadata.
	// Zero/nil means unknown, not an inferred capability.
	ContextWindow int64    `json:"contextWindow,omitempty"`
	Inputs        []string `json:"inputs,omitempty"`
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Provider      string   `json:"provider,omitempty"`
	IsDefault     bool     `json:"isDefault,omitempty"`
	// Efforts are the reasoning levels this specific model accepts, in the
	// provider's own ascending order. Empty means the model takes no effort
	// setting, which is a real answer rather than a missing one — Sonnet 4.5
	// and Haiku 4.5 accept none while the 5 family accepts five — so a picker
	// must render no effort control at all rather than an empty one. A nil list
	// means the provider did not say.
	Efforts       []string `json:"efforts,omitzero"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
	// SupportsFast reports that the model can run on the provider's faster tier.
	SupportsFast bool `json:"supportsFast,omitempty"`
	// LastUsedAt is the latest activity of a session in scope whose current model
	// is this model. It is derived from session history on every read, never
	// stored on the cached catalog, and absent for a model no session ran.
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
	// RequiresVersion is the oldest agent CLI version that can use this model.
	// It is set only when the installed CLI is older, so a picker can show the
	// model as unavailable instead of letting a launch fail.
	RequiresVersion string `json:"requiresVersion,omitempty"`
	// UnavailableReason is display text explaining why the model cannot be
	// selected right now and how to fix it.
	UnavailableReason string `json:"unavailableReason,omitempty"`
}

// AgentModelCatalog is AO's normalized model-picker response.
type AgentModelCatalog struct {
	// Providers includes reported provider IDs even when they currently have no models.
	Providers []string `json:"providers,omitempty"`
	// ConfiguredProviders names providers with credential configuration observed
	// during discovery. Presence is not proof of authorization; absence is unknown.
	// Only provider IDs are exposed, never credential values or source paths.
	ConfiguredProviders []string `json:"configuredProviders,omitempty"`
	// RunnableModels names the models the agent itself lists as ones it can run
	// now, when the rest of Models come from a local catalog of every provider
	// it knows (OpenCode's), there to browse. Empty means not known.
	RunnableModels   []string             `json:"runnableModels,omitempty"`
	AgentID          string               `json:"agentId"`
	SelectionMode    ModelSelectionMode   `json:"selectionMode" enum:"catalog,text,mode"`
	Models           []AgentModelInfo     `json:"models"`
	CustomModelEntry CustomModelEntryMode `json:"customModelEntry" enum:"none,direct,configured"`
	// AllowCustom is retained for compatibility and is true only for direct entry.
	AllowCustom    bool   `json:"allowCustom"`
	Source         string `json:"source"`
	CustomEndpoint bool   `json:"customEndpoint,omitempty"`
	// Metadata describes the non-sensitive installed adapter inputs used for
	// discovery (for example the resolved binary and adapter source kind).
	Metadata map[string]string `json:"metadata,omitempty"`
	// InputFingerprint changes whenever an upgrade, auth/config input, or
	// project scope could produce a different catalog.
	InputFingerprint string `json:"inputFingerprint,omitempty"`
	// BinaryVersion is the legacy wire name for AO's non-sensitive executable
	// and configuration metadata fingerprint.
	BinaryVersion string     `json:"binaryVersion,omitempty"`
	FetchedAt     time.Time  `json:"fetchedAt"`
	ValidatedAt   time.Time  `json:"validatedAt,omitempty"`
	LastSuccessAt *time.Time `json:"lastSuccessAt,omitempty"`
	RefreshState  string     `json:"refreshState,omitempty" enum:"idle,queued,refreshing,error"`
	RefreshError  string     `json:"refreshError,omitempty"`
	RetryAt       *time.Time `json:"retryAt,omitempty"`
	// RefreshRecommended tells cache-first clients to revalidate in the
	// background while continuing to display the cached catalog.
	RefreshRecommended bool   `json:"refreshRecommended,omitempty"`
	Stale              bool   `json:"stale"`
	Warning            string `json:"warning,omitempty"`
	// WarningCode classifies Warning when it is an authentication problem, so
	// clients can offer the agent's login instead of showing provider text.
	// auth_required: the agent is signed out or its credential was rejected.
	// auth_expired: a stored login's access token expired; the agent CLI
	// renews it on its next run.
	WarningCode string `json:"warningCode,omitempty" enum:"auth_required,auth_expired"`
}

// Model catalog warning codes.
const (
	ModelCatalogWarningAuthRequired = "auth_required"
	ModelCatalogWarningAuthExpired  = "auth_expired"
)

// CachedAgentModelCatalog is the persistence record used by the model-catalog
// service. CatalogJSON contains a serialized AgentModelCatalog.
type CachedAgentModelCatalog struct {
	AgentID          string
	ProjectID        string
	BinaryVersion    string // Legacy field name for the discovery-input metadata fingerprint.
	CatalogJSON      string
	Source           string
	FetchedAt        time.Time
	MetadataJSON     string
	InputFingerprint string
	LastSuccessAt    time.Time
	RefreshState     string
	RefreshError     string
	RetryCount       int64
	RetryAt          time.Time
	Generation       int64
}

// AgentModelCatalogCache persists normalized model catalogs across daemon
// restarts. Global catalogs use the empty project scope; BinaryVersion tracks
// the installed agent/config fingerprint used for invalidation.
type AgentModelCatalogCache interface {
	GetAgentModelCatalog(ctx context.Context, agentID, projectID string) (CachedAgentModelCatalog, bool, error)
	ListAgentModelCatalogsByAgent(ctx context.Context, agentID string) ([]CachedAgentModelCatalog, error)
	UpsertAgentModelCatalog(ctx context.Context, record CachedAgentModelCatalog) error
}

// AgentModelCatalogScopeCache supports daemon-wide startup prefetch while
// keeping the smaller cache contract easy to fake at focused boundaries.
type AgentModelCatalogScopeCache interface {
	ListAgentModelCatalogs(ctx context.Context) ([]CachedAgentModelCatalog, error)
}

// AgentModelEfforts are the reasoning levels an ACP session advertised for the
// model it selected. Empty Efforts is a known answer that the model takes no
// effort setting.
type AgentModelEfforts struct {
	Efforts       []string `json:"efforts"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
}

// AgentModelEffortProber optionally probes the reasoning levels of one model
// selected in task setup without rediscovering the model list.
type AgentModelEffortProber interface {
	ProbeModelEfforts(ctx context.Context, request AgentModelDiscoveryRequest) (AgentModelEfforts, error)
}

// AgentModelDiscoveryRequest describes one bounded, adapter-defined model
// discovery attempt. Args remain owned by the concrete discovery adapter.
type AgentModelDiscoveryRequest struct {
	AgentID    string
	Binary     string
	WorkingDir string
	Env        map[string]string
	// Model names one advertised model for an effort probe; ordinary catalog
	// discovery leaves it empty.
	Model string
	// CredentialType names a cloud credential kind (e.g. "anthropic_api_key")
	// when discovery must reflect the models a *cloud* session's pushed
	// credential can run rather than the local machine's own auth. Adapters that
	// gate their catalog on provider presence (opencode) honor it; others ignore
	// it. Empty for ordinary local, project-scoped discovery.
	CredentialType string
}

// AgentModelDiscoverer isolates CLI execution and discovery-input
// fingerprinting from the core agent service.
type AgentModelDiscoverer interface {
	Discover(ctx context.Context, request AgentModelDiscoveryRequest) (AgentModelCatalog, error)
	// CatalogFingerprint summarizes every input a discovery run would read: the
	// resolved executable plus any configuration the adapter consults. The
	// service compares it against the cached catalog's fingerprint, so it must
	// change whenever the catalog those inputs produce would change, and it must
	// stay cheap enough to compute before deciding to skip discovery.
	CatalogFingerprint(ctx context.Context, request AgentModelDiscoveryRequest) string
	Manual(agentID string) AgentModelCatalog
}

// AgentExitDetectionMode describes how AO learns that an agent CLI process
// ended while its terminal runtime remains alive.
type AgentExitDetectionMode string

const (
	// AgentExitDetectionSupervisor means AO must wrap the CLI in its generic
	// process supervisor because the adapter has no reliable exit hook.
	AgentExitDetectionSupervisor AgentExitDetectionMode = "supervisor"
)

// AgentInterruptInputProvider selects a native cancellation key for TUIs where
// Ctrl+C does not cancel the active turn. The input is sent without Enter.
type AgentInterruptInputProvider interface {
	InterruptInput() string
}

// AgentQuestionCancelInputProvider selects the key that cancels a waiting question or approval in TUIs where the
// interrupt key does not. The input is sent without Enter.
type AgentQuestionCancelInputProvider interface {
	QuestionCancelInput() string
}

// AgentExitDetector is an optional adapter capability. Adapters that omit it
// keep their existing launch behavior.
type AgentExitDetector interface {
	ExitDetectionMode() AgentExitDetectionMode
}

// AgentPromptReadinessProvider is an optional capability for interactive
// adapters that receive their first task after startup. It lets AO wait until a
// terminal UI is ready before injecting text through the runtime. When the
// adapter also implements TerminalActivityDetector, an authoritative idle
// detection takes precedence over the fallback text patterns.
type AgentPromptReadinessProvider interface {
	PromptReadinessHints(ctx context.Context, cfg LaunchConfig) (PromptReadinessHints, error)
}

// AgentAfterStartPromptBuilder is an optional capability for interactive
// adapters that need to combine launch-only context with the first user turn.
// AO calls it exactly once per after-start delivery and sends the returned
// value only after the runtime is ready.
type AgentAfterStartPromptBuilder interface {
	BuildAfterStartPrompt(ctx context.Context, cfg LaunchConfig) (string, error)
}

// AgentTerminalMessageEncoder encodes semantic messages for native terminal input.
type AgentTerminalMessageEncoder interface {
	EncodeTerminalMessage(message string) (string, error)
}

// AgentAfterStartCommand selects native TUI state before AO delivers the first
// task. Confirmation must come from the current terminal output, so an ignored
// command cannot silently launch a task with the wrong model.
type AgentAfterStartCommand interface {
	AfterStartCommand(ctx context.Context, cfg LaunchConfig) (string, error)
	AfterStartCommandApplied(cfg LaunchConfig, output string) bool
}

// AfterStartSubmitState reports whether a first turn typed after startup has been durably accepted by the native agent or remains in its current input.
type AfterStartSubmitState string

const (
	// AfterStartSubmitted requires native acceptance evidence for this turn.
	AfterStartSubmitted AfterStartSubmitState = "submitted"
	// AfterStartDraftPending proves the typed turn remains in the current composer, where a bounded Enter-only retry can submit that draft.
	AfterStartDraftPending AfterStartSubmitState = "draft"
	// AfterStartSubmitUnknown proves neither. AO never retries Enter here.
	AfterStartSubmitUnknown AfterStartSubmitState = "unknown"
)

// AgentAfterStartSubmitConfirmer confirms native acceptance of an after-start turn.
type AgentAfterStartSubmitConfirmer interface {
	PrimesAfterStartSubmit() bool
	AfterStartSubmitState(context.Context, LaunchConfig, string, string) (AfterStartSubmitState, error)
}

// TerminalActivityDetector derives activity only from authoritative terminal UI markers.
type TerminalActivityDetector interface {
	DetectTerminalActivity(output string) (domain.ActivityState, bool)
}

// TurnFailure is a provider turn that ended on an error, and when it ended.
type TurnFailure struct {
	At      time.Time
	Message string
	// Interrupted marks a turn the user interrupted (Esc) rather than one
	// that ended on an error.
	Interrupted bool
}

// TranscriptTurnFailureDetector is implemented by adapters whose harness can
// end a turn without firing the hook that reports the turn's end, while still
// recording that end in its native transcript. Codex runs its Stop hook only
// after a successful turn, and fires no Stop when Esc interrupts one; Claude
// Code fires no hook at all for an Esc interrupt. Without this such a turn
// left the session active until the stale-activity observer screen-proved it
// idle.
type TranscriptTurnFailureDetector interface {
	// LastTurnFailure reports the newest turn end recorded in the transcript
	// when that turn ended on an error or was interrupted and no later turn
	// has started. ok is false for a successful or still-running turn, and
	// for a transcript that is missing or not the harness's own.
	LastTurnFailure(ctx context.Context, transcriptPath string) (failure TurnFailure, ok bool, err error)
}

// QueuedTerminalMessage is a message sent while a turn ran, which the agent has not taken up yet.
type QueuedTerminalMessage struct {
	// ID is the same each time the message is read.
	ID   string
	Text string
}

// TerminalMessageQueueReader is implemented by adapters whose transcript records the messages waiting behind a turn.
type TerminalMessageQueueReader interface {
	QueuedTerminalMessages(ctx context.Context, transcriptPath string) ([]QueuedTerminalMessage, error)
}

// TranscriptContinuation describes a conversation that a harness handed off
// from its current native transcript to a successor native session (for
// example Claude Code writing a "continued-in" record when moving a turn to a
// background session without emitting Stop on the original session).
type TranscriptContinuation struct {
	TargetSessionID string
	TargetPath      string
	At              time.Time
	TargetExists    bool
	// TargetCompleted reports explicit transcript proof that the successor's
	// newest turn ended (e.g. stop_hook_summary without preventedContinuation,
	// turn_duration, or Esc interrupt).
	TargetCompleted       bool
	TargetCompletedAt     time.Time
	TargetInterrupted     bool
	FinalAssistantMessage string
}

// TranscriptContinuationDetector is implemented by adapters whose harness can
// hand off a live conversation to a successor native session without emitting
// Stop or SessionEnd on the original session.
type TranscriptContinuationDetector interface {
	DetectTranscriptContinuation(ctx context.Context, transcriptPath string) (TranscriptContinuation, bool, error)
}

// NativeMessage is one message a harness recorded: a user prompt, or an
// assistant reply when Assistant is set.
type NativeMessage struct {
	Assistant bool
	Text      string
	At        time.Time
}

// NativeSessionSnapshot is what a harness reports about one live top-level session.
type NativeSessionSnapshot struct {
	// SessionID and LaunchID name the AO launch it runs in, when the harness records them.
	SessionID domain.SessionID
	LaunchID  string

	WorkspacePath  string
	AgentSessionID string
	TranscriptPath string
	StartedAt      time.Time
	// Working is the harness's own report that a turn is running.
	Working bool
	// Messages are the user and assistant messages from the transcript's tail,
	// oldest first, so turns that finished between polls can all be replayed.
	Messages []NativeMessage
}

// NativeSessionObserver is implemented by adapters whose harness can't call AO's
// hooks but reports its live sessions itself. ok is false when the installed
// version doesn't need it, so hook signals aren't doubled.
type NativeSessionObserver interface {
	ObserveNativeSessions(ctx context.Context, dataDir string) (sessions []NativeSessionSnapshot, ok bool, err error)
}

// TerminalActivityOptions lets an adapter declare how the shared observer
// should read its terminal and which native decision states it can report.
type TerminalActivityOptions struct {
	PreferStyledOutput bool
	// RawOutputFallback lets a PreferStyledOutput adapter keep reconciling
	// from raw output when the runtime reports
	// ErrStyledTerminalOutputUnavailable (older ConPTY pty-hosts). Adapters
	// whose detection is only sound on the rendered screen leave it false.
	RawOutputFallback bool
	SupportsBlocked   bool
}

// TerminalActivityOptionsProvider exposes an adapter's terminal observation needs.
type TerminalActivityOptionsProvider interface {
	TerminalActivityOptions() TerminalActivityOptions
}

// TurnInterruptKey declares a key that stops a running turn without exiting
// the harness. Harnesses without this capability refuse explicit Stop turn.
type TurnInterruptKey interface {
	InterruptKey() string
}

// EmptyComposerDetector is an opt-in safety capability for unsolicited
// coordination sent to an already-running interactive agent. It must return
// true only when current terminal evidence positively proves that the active
// composer contains no human-authored draft. A stale activity=idle fact alone
// is insufficient because typing into a composer does not emit a lifecycle
// hook until the human submits it.
type EmptyComposerDetector interface {
	ComposerIsEmpty(output string) bool
}

// WaitingInputComposerReadiness is an opt-in capability for adapters where an
// empty composer authoritatively proves that a durable waiting_input state is
// safe for unsolicited delivery. EmptyComposerDetector alone is insufficient:
// other harnesses can render an empty composer beside a permission or
// structured-input boundary.
type WaitingInputComposerReadiness interface {
	EmptyComposerProvesWaitingInputReady() bool
}

// ContinuousTerminalActivityDetector is implemented by adapters whose TUI is
// the only authoritative source for some activity transitions. These adapters
// are sampled on every observer tick, including while idle or waiting for
// input, so terminal state can move in either direction.
type ContinuousTerminalActivityDetector interface {
	TerminalActivityDetector
	ContinuouslyDetectTerminalActivity() bool
}

// WaitingTerminalActivityDetector is implemented by non-continuous terminal
// detectors that can authoritatively recover from a durable waiting-input state.
type WaitingTerminalActivityDetector interface {
	TerminalActivityDetector
	ContinuouslyDetectTerminalActivityWhileWaiting() bool
}

// PromptReadinessHints describes when an after-start prompt should be sent.
// Empty patterns mean "send immediately" unless the adapter also implements
// TerminalActivityDetector, in which case AO waits for an authoritative idle
// detection. A non-positive timeout always preserves immediate delivery.
type PromptReadinessHints struct {
	// RequireReady refuses delivery when startup markers are absent or the wait budget expires.
	RequireReady bool
	// RequireCurrentLaunchSignal requires the lifecycle's first signal for this launch in addition
	// to a terminal marker. This prevents preserved pane history from proving current readiness.
	RequireCurrentLaunchSignal bool
	InitialDelay               time.Duration
	Patterns                   []string
	PollInterval               time.Duration
	Timeout                    time.Duration
	Lines                      int
	// RenderedScreen matches against the runtime's rendered current viewport
	// (StyledTerminalOutputReader) instead of the raw output ring. Full-screen
	// TUIs draw on the alternate screen, so their text never appears as a
	// contiguous run in raw output. Runtimes without a rendered view for the
	// handle fall back to raw output.
	RenderedScreen bool
	// MatchRenderedScreen lets a reviewer recognize a structured prompt footer.
	// It receives the reviewer ID and an ANSI-stripped rendered frame, never raw output or scrollback
	// alone, and replaces Patterns as the readiness test when set.
	MatchRenderedScreen func(reviewerID, screen string) bool
	// BlockingPatterns hold readiness while any of them is visible, for startup
	// dialogs that also show a ready marker. If one is still visible when
	// Timeout elapses, delivery is abandoned instead of typed into the dialog.
	BlockingPatterns []string
}

// AgentResolver maps a session's harness onto the Agent adapter that drives it,
// so the Session Manager can spawn (and restore) a different agent per session
// without depending on the concrete adapter registry. ok=false means no adapter
// is registered for that harness.
type AgentResolver interface {
	Agent(harness domain.AgentHarness) (Agent, bool)
}

// SubmitActivitySignaler is an OPTIONAL capability an Agent adapter may
// implement to report whether its harness emits a prompt-submit signal (one
// that flips Activity.State to active). Without it the confirm loop could
// never observe active and would only burn its budget on spurious Enter
// nudges.
//
// The Session Manager uses this as one half of the bounded Enter
// re-submission gate for both ordinary messages and switched-agent
// continuations; it also requires BlockedActivitySignaler before it will
// nudge — see harnessNudgeSafe.
type SubmitActivitySignaler interface {
	EmitsSubmitActivity() bool
}

// SemanticMessageAcceptanceSignaler is implemented only by TUI adapters whose
// native prompt hook returns the accepted prompt text to AO. It lets internal
// durable senders correlate a specific message with provider acceptance.
type SemanticMessageAcceptanceSignaler interface {
	EmitsSemanticMessageAcceptance() bool
}

// BlockedActivitySignaler is an OPTIONAL capability an Agent adapter may
// implement to report whether its harness emits a decision-pause signal (a
// permission/approval prompt that flips Activity.State to blocked) AND can
// clear that state before the turn ends — which requires the pre/post-tool-
// use trio so lifecycle can correlate the approved tool's post with the dialog
// that blocked the session. The Enter-only nudge is only SAFE when this is
// true: a harness that submits but cannot report blocked leaves the confirm
// loop unable to tell an unsubmitted draft from a pending permission dialog,
// so an Enter meant to resubmit the draft could instead answer the dialog.
//
// Two adapters satisfy this today:
//
//   - claude-code installs the pre/post-tool-use trio that lets lifecycle
//     correlate the approved tool's post with the dialog and clear blocked
//     before the turn ends.
//   - kimchi installs the same trio and maps Notification(permission_prompt)
//     to ActivityBlocked. Unlike claude-code, kimchi has no separate
//     permission-request hook — the blocked signal arrives via a Notification
//     event whose payload carries tool_use_id, which the lifecycle correlator
//     matches against the inflight map populated by PreToolUse.
//
// codex maps permission-request to waiting_input and opts out (no tool trio →
// blocked could not be cleared). Adapters that later gain a correlatable
// blocked signal implement this interface to opt in.
type BlockedActivitySignaler interface {
	EmitsBlockedActivity() bool
}

// StartupInputReadinessSignaler is an OPTIONAL capability for a TUI adapter
// whose first lifecycle hook cannot arrive until native startup dialogs have
// cleared and the agent can safely accept pane input. AO gates user and
// automation writes on FirstSignalAt only for adapters that opt in here;
// hookless adapters must remain usable without manufacturing a signal.
type StartupInputReadinessSignaler interface {
	FirstSignalProvesInputReady() bool
}

// ActiveTurnSteerer is an OPTIONAL capability an Agent adapter implements when
// submitting input while its harness is mid-turn STEERS the running turn rather
// than being swallowed, queued, or applied to a dialog. AO uses it to decide
// whether an unsolicited coordination message may be written into an active
// session. Adapters that do not implement it are treated as unsafe to steer, so
// an unknown harness is only ever written to while idle.
type ActiveTurnSteerer interface {
	SteersActiveTurn() bool
}

// MetadataKeyAgentSessionID and MetadataKeyNativeTranscriptPath bridge typed session metadata onto SessionRef without adapters hard-coding domain JSON vocabulary.
const (
	MetadataKeyAgentSessionID       = "agentSessionId"
	MetadataKeyNativeTranscriptPath = "nativeTranscriptPath"
)

// MetadataKeySessionMode is the SessionRef.Metadata key that carries the
// current session mode (e.g. "chat" or "tui").
const MetadataKeySessionMode = "sessionMode"

// MetadataKeyTitle and MetadataKeySummary are the SessionRef.Metadata keys
// carrying a session's human title and one-line summary. They are the shared
// vocabulary every adapter reports under, so the dashboard renders agents
// uniformly.
const (
	MetadataKeyTitle   = "title"
	MetadataKeySummary = "summary"
)

// AgentConfig is the typed per-project agent config handed to adapters at
// launch. It aliases domain.AgentConfig so storage, services, and adapters
// share one definition without a translation layer.
type AgentConfig = domain.AgentConfig

// ConfigSpec describes the agent-specific config keys AO can expose to users.
type ConfigSpec struct {
	Fields []ConfigField
}

// ConfigField describes one user-facing agent config key.
type ConfigField struct {
	Key         string
	Type        ConfigFieldType
	Description string
	Required    bool
	Default     any
	Enum        []string
}

// ConfigFieldType is the primitive value kind AO expects for a field.
type ConfigFieldType string

// The primitive value kinds a ConfigField can declare.
const (
	ConfigFieldString     ConfigFieldType = "string"
	ConfigFieldBool       ConfigFieldType = "bool"
	ConfigFieldNumber     ConfigFieldType = "number"
	ConfigFieldStringList ConfigFieldType = "string_list"
	ConfigFieldEnum       ConfigFieldType = "enum"
)

// LaunchConfig carries inputs needed to build a new agent launch command.
type LaunchConfig struct {
	Config      AgentConfig
	DataDir     string
	IssueID     string
	Kind        domain.SessionKind
	Permissions PermissionMode
	Prompt      string
	SessionID   string
	// NativeSessionID optionally asks an adapter that supports caller-assigned
	// native identities to use this id for a fresh provider conversation. It is
	// deliberately separate from SessionID: one stable AO session may create
	// several provider-native conversations over its lifetime. Adapters whose
	// CLI assigns native ids ignore this field and report the id through hooks.
	NativeSessionID string
	// AllowedTools and DisallowedTools scope the agent to a tool allowlist when
	// it runs in a non-bypass permission mode (allow rules auto-approve, deny
	// rules auto-reject). They are the enforced read-only guarantee the reviewer
	// relies on: bypassPermissions ignores both lists, so a restricted launch
	// must leave Permissions off bypass. Empty means no restriction, so worker
	// sessions are unaffected.
	AllowedTools     []string
	DisallowedTools  []string
	SystemPrompt     string
	SystemPromptFile string
	WorkspacePath    string
	// Env is the environment the runtime layers over the daemon's own for this
	// launch (the project env plus AO's variables). The session manager sets it
	// for PreLaunch and command construction, so an adapter prepares the
	// provider config, and picks the flags, the launched process will actually
	// read (for example a project CLAUDE_CONFIG_DIR). A key set to "" is unset
	// in the launch; a key absent here keeps the daemon's value. Read-only.
	Env map[string]string
}

// AgentConnectorArgs is implemented by adapters whose CLI takes extra tool servers on its command line.
type AgentConnectorArgs interface {
	ConnectorArgs(ctx context.Context, servers []ChatMCPServerConfig, token, file string) (args []string, env map[string]string, err error)
}

// WorkspaceHookConfig carries inputs needed to install workspace-local agent hooks.
type WorkspaceHookConfig struct {
	Config           AgentConfig
	DataDir          string
	Env              map[string]string
	SessionID        string
	SystemPrompt     string
	SystemPromptFile string
	WorkspacePath    string
	ChatMode         bool
	// Restore fields are empty for fresh launches. NativeSessionID is the exact
	// selected identity after imported-session preparation, never a guessed id;
	// ImportConfigDir is set only while that identity is an import's.
	NativeSessionID string
	ImportConfigDir string
}

// RestoreConfig carries inputs needed to continue an existing native agent session.
type RestoreConfig struct {
	Config          AgentConfig
	DataDir         string
	Kind            domain.SessionKind
	Permissions     PermissionMode
	AllowedTools    []string
	DisallowedTools []string
	Session         SessionRef
	// Prompt is an optional new user turn to submit while resuming the native
	// conversation. Adapters whose CLI accepts a resume-time positional prompt
	// should append it to the restore command; after-start adapters leave it
	// empty and receive the turn through the interactive terminal instead.
	Prompt string
	// SystemPrompt carries the session's standing instructions (e.g. the
	// orchestrator role). Agent CLIs rebuild their system prompt from flags on
	// resume — it is not part of the transcript — so adapters whose CLI has a
	// system-prompt flag should re-apply this in their resume command.
	SystemPrompt     string
	SystemPromptFile string
	// Env is the environment the runtime layers over the daemon's own for the
	// resumed process, as LaunchConfig.Env is for a launch.
	Env map[string]string
}

// NativeRestoreVerifier is required by CLIs whose resume command can silently
// open fresh history. AO checks current-generation native evidence and a
// rendered viewport before publishing the replacement runtime.
type NativeRestoreVerifier interface {
	VerifyNativeRestore(context.Context, RestoreConfig, string, string) (bool, error)
}

// TerminalMessageInputGuard opts a harness into serialized pane input and
// validates pasted messages against the current rendered composer. Raw user
// keystrokes remain available for native decisions and editing drafts.
type TerminalMessageInputGuard interface {
	ValidateTerminalMessage(output, message string) error
}

// SessionRef identifies an AO session whose agent-owned metadata may be read.
type SessionRef struct {
	ID            string
	Metadata      map[string]string
	WorkspacePath string
	// DataDir is AO's isolated state root. Native lifecycle commands must use it
	// as their stable working/configuration root, never the session worktree.
	DataDir string
}

// SessionInfo contains agent-owned session metadata.
type SessionInfo struct {
	AgentSessionID string
	Metadata       map[string]string
	Title          string
	Summary        string
}

// PermissionMode controls how much review an agent requires before acting. It
// is a type alias for domain.PermissionMode so adapters keep using
// ports.PermissionMode while the typed AgentConfig (in domain) reuses the same
// type.
type PermissionMode = domain.PermissionMode

// The permission modes adapters map onto their agent's native approval flags.
// These re-export the domain constants so existing adapter code is unchanged.
const (
	PermissionModeDefault           = domain.PermissionModeDefault
	PermissionModeAcceptEdits       = domain.PermissionModeAcceptEdits
	PermissionModeAuto              = domain.PermissionModeAuto
	PermissionModeBypassPermissions = domain.PermissionModeBypassPermissions
	PermissionModeAsk               = domain.PermissionModeAsk
)

// NormalizePermissionMode collapses an empty or unrecognized mode to
// PermissionModeDefault, leaving the known modes unchanged. Adapters call
// it so a stored value they don't recognize defers to the agent's own config
// (usually by emitting no flag) rather than mapping onto a bogus one.
func NormalizePermissionMode(mode PermissionMode) PermissionMode {
	switch mode {
	case PermissionModeDefault,
		PermissionModeAcceptEdits,
		PermissionModeAuto,
		PermissionModeBypassPermissions,
		PermissionModeAsk:
		return mode
	default:
		return PermissionModeDefault
	}
}

// PromptDeliveryStrategy describes how AO should deliver the initial prompt.
type PromptDeliveryStrategy string

// How the orchestrator hands the initial prompt to a freshly launched agent.
const (
	PromptDeliveryInCommand   PromptDeliveryStrategy = "in_command"
	PromptDeliveryAfterStart  PromptDeliveryStrategy = "after_start"
	PromptDeliveryCustomAgent PromptDeliveryStrategy = "custom_agent"
)

// AgentInteractiveNativeRestorer requires a strict, taskless initialization after
// runtime launch. It never exposes fresh argv as a successful ordinary resume.
type AgentInteractiveNativeRestorer interface {
	PrepareNativeRestore(context.Context, RestoreConfig) (NativeRestoreInitialization, error)
}

// NativeRestoreInitialization is private to one restore attempt. The manager
// requires StyledTerminalOutputReader current viewport evidence, never raw history.
// The adapter
// validates native history and interprets current terminal/witness evidence;
// the manager alone owns runtime I/O, deadlines, publication and cleanup.
type NativeRestoreInitialization interface {
	Argv() []string
	LaunchEnv() map[string]string
	ResumeInput() string
	TargetID() string
	Ready(context.Context, string, string) (bool, error)
	Restored(context.Context, string, string) (bool, error)
}

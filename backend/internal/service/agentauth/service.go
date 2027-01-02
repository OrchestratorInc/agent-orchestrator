// Package agentauth owns the fixed, daemon-trusted authentication plans for
// supported harnesses. Clients select an agent and a reviewed login method;
// commands stay private, and optional credentials never appear in API results.
package agentauth

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/mastracode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/minimaxcode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/omp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/primeagent"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

// ExecutableFinder resolves an executable on the host PATH.
type ExecutableFinder interface {
	LookPath(string) (string, error)
}

// AgentBinaryResolver resolves an agent through the same adapter-aware search
// used by normal session startup, including managed install locations outside
// the daemon PATH.
type AgentBinaryResolver interface {
	ResolveAgentBinary(context.Context, string) (string, error)
}

type executableFinderFunc func(string) (string, error)

func (f executableFinderFunc) LookPath(name string) (string, error) { return f(name) }

// Action describes the native authentication action a plan offers.
type Action string

const (
	// ActionLogin opens an agent's native login flow.
	ActionLogin Action = "login"
	// ActionLogout opens an agent's native logout flow.
	ActionLogout Action = "logout"
	// ActionConnect connects this computer to a signed-in account's service.
	ActionConnect Action = "connect"
	// ActionSetup opens an agent's native provider/setup flow.
	ActionSetup Action = "setup"
	// ActionInstructions points the user to agent-owned setup documentation.
	ActionInstructions Action = "instructions"
)

// LaunchMode describes how the user enters an agent-owned authentication or
// provider setup flow.
type LaunchMode string

const (
	// LaunchTerminal opens a daemon-owned terminal running a reviewed command.
	LaunchTerminal LaunchMode = "terminal"
	// LaunchDocumentation opens the agent's official setup documentation.
	LaunchDocumentation LaunchMode = "documentation"
)

// Plan is the display-safe authentication plan for one harness. Trusted
// command and terminal details remain private to this package.
type Plan struct {
	AgentID    string     `json:"agentId"`
	Action     Action     `json:"action"`
	LaunchMode LaunchMode `json:"launchMode" enum:"terminal,documentation"`
	Available  bool       `json:"available"`
	// LogoutCommand is empty when native logout is unsupported. It is display
	// text only; clients cannot supply or override the private command.
	LogoutCommand string `json:"logoutCommand,omitempty"`
	logoutCommand []string
	// ConnectCommand is set when signing in does not by itself connect this
	// computer. Display text only, like LogoutCommand.
	ConnectCommand   string `json:"connectCommand,omitempty"`
	DisplayCommand   string `json:"displayCommand,omitempty"`
	Guidance         string `json:"guidance,omitempty"`
	DocumentationURL string `json:"documentationUrl"`
	Reason           string `json:"reason,omitempty"`
	// CustomEndpoint is present for harnesses that accept a user-supplied base
	// URL and API key in place of native login. The key is never included.
	CustomEndpoint *harnessendpoint.Status `json:"customEndpoint,omitempty"`
	// Methods lists the login methods supported by the background UI flow.
	Methods       []LoginMethod `json:"methods,omitempty"`
	command       []string
	title         string
	terminalInput string
	// initialInput and initialInputReadyStates, when set, make the daemon inject
	// the reviewed input automatically once the terminal renders a known ready
	// state, instead of waiting for the user to trigger terminalInput.
	initialInput            string
	initialInputReadyStates []shellterm.InitialInputReadyState
	// sendInitialInputOnReadyTimeout delivers initialInput even when no ready
	// state appears in time, for harnesses whose input is safe once started.
	sendInitialInputOnReadyTimeout bool
	// prepareWorkspace, when set, runs reviewed harness-specific setup against
	// the plan's stable auth workspace before the terminal launches (for
	// example pre-recording workspace trust so a first-run dialog cannot
	// swallow the login flow).
	prepareWorkspace func(context.Context, string) error
	launcher         string
	launcherArgs     []string
	hiddenTerminal   bool
	// guidedMethods are background login methods for a CLI whose sign-in
	// exists only in its interactive menu: each runs the plan's command in a
	// hidden terminal and walks the menu with the reviewed steps.
	guidedMethods map[string][]guidedStep
	// signInKeepsRunning marks a CLI that stays open after signing in, so a
	// background sign-in finishes once the harness's auth probe passes.
	signInKeepsRunning bool
	// loginURLRules allow the sign-in link printed in the hidden terminal to
	// be shown in the panel.
	loginURLRules []loginURLRule
	// guidedPlatforms limits guidedMethods and signInKeepsRunning to the
	// operating systems where the harness's auth probe can confirm a sign-in
	// while the CLI runs. Empty means every platform.
	guidedPlatforms []string
	// signedInScreens are texts the CLI shows only once it is signed in, and
	// signOutSteps lead from them back to its login menu. A CLI that shows the
	// menu only when signed out would otherwise leave a guided login waiting
	// for a menu that never appears: seen before the method's first step is
	// sent, the sign-out steps run first, so the login replaces the existing
	// sign-in.
	signedInScreens []string
	signOutSteps    []guidedStep
	// codePrompts are the texts, in lower case, a guided login's CLI shows
	// when it waits for the authorization code the browser page displays;
	// they match the screen without regard to case. While one shows, the
	// panel offers its code box and SubmitLoginCode types the code into the
	// CLI. codeRejected is the text the CLI shows when it rejects that code.
	codePrompts  []string
	codeRejected string
	// unsupportedScreens are texts of CLI screens a guided login has no
	// reviewed step for. The hidden terminal offers no way to answer them, so
	// a login that reaches one fails at once instead of waiting out its
	// deadline. methodUnsupportedScreens are such screens for one guided
	// method only, matched like a step's screen (readyText without
	// unlessText); their other step fields are unused.
	unsupportedScreens       []string
	methodUnsupportedScreens map[string][]guidedStep
	// loginCommand is a login subcommand and flags that sign in by printing
	// the sign-in link and waiting for its code, without opening a browser;
	// loginCommandMethod is the guided method it replaces. When the CLI's
	// help for the subcommand lists every flag, that method runs it instead
	// of walking its menu steps, and the panel opens the link.
	// loginCommandDone is the text the command prints once it has signed in;
	// it must show when the command exits for the login to succeed.
	loginCommand       []string
	loginCommandMethod string
	loginCommandDone   string
	// nativeShowsApproval marks a native command that prints its sign-in link
	// and matching code, then exits once the browser approves them.
	nativeShowsApproval bool
	// accountFolders lets a guided method add an agent account: it runs in
	// the account folder the account catalog describes, with that folder's
	// arguments, and finishes on that folder's sign-in check (the CLI's own
	// auth probe reads the computer's login, not the folder's).
	accountFolders bool
	// accountEnv is the account folder's environment a guided account login's
	// terminal runs with.
	accountEnv map[string]string
}

// currentGOOS is the platform guidedPlatforms is checked against; tests
// replace it.
var currentGOOS = runtime.GOOS

// guidedSupported reports whether this plan's guided methods and
// keep-running completion apply on this platform.
func (p Plan) guidedSupported() bool {
	return len(p.guidedPlatforms) == 0 || slices.Contains(p.guidedPlatforms, currentGOOS)
}

// TerminalOpener opens the daemon-trusted terminal used for a native
// authentication command.
type TerminalOpener interface {
	OpenCommandTerminal(context.Context, shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error)
	IsShellTerminalChildAlive(context.Context, string) (bool, error)
	CommandTerminalHandles(context.Context, string) ([]string, error)
}

// StartResult is the display-safe result of starting a native authentication
// flow. Command arguments remain private to the resolved plan.
type StartResult struct {
	AgentID       string                  `json:"agentId"`
	Action        Action                  `json:"action"`
	Guidance      string                  `json:"guidance,omitempty"`
	TerminalInput string                  `json:"terminalInput,omitempty"`
	Terminal      shellterm.ShellTerminal `json:"terminal"`
}

// Service resolves the fixed authentication registry through AO's registered
// harness adapters, with direct PATH lookup only for callers without one.
// dataDir roots the stable per-harness auth workspaces used by plans with a
// prepareWorkspace hook.
type Service struct {
	executables ExecutableFinder
	agents      AgentBinaryResolver
	terminals   TerminalOpener
	dataDir     string
	// endpointProbeClient asks a custom endpoint which auth style it accepts;
	// nil uses harnessendpoint.ProbeClient. Tests point it at a local server.
	endpointProbeClient *http.Client
	onEndpointChanged   func(string)
	selfExecutable      func() (string, error)
	mu                  sync.Mutex
	// keysMu serializes changes to AO's provider keys and their OS user
	// environment copies: saves, removals and the startup republication.
	keysMu         sync.Mutex
	operations     map[string]*loginOperation
	terminalStarts map[string]bool
	// unclosedConnects holds, per harness, the hidden connect terminal that
	// could not be closed, so the next login, logout or connect retries it.
	unclosedConnects map[string]string
	// loginAttempts holds the latest login of each harness that needs connecting.
	loginAttempts  map[string]*loginAttempt
	closed         bool
	commandContext func(context.Context, string, ...string) *exec.Cmd
	loginTimeout   time.Duration
	// loginCommands caches hasLoginCommand's answer per binary file, so a
	// sign-in does not wait for the CLI's help each time it starts.
	loginCommandsMu sync.Mutex
	loginCommands   map[loginCommandKey]bool
}

// New creates an authentication-plan service.
func New(executables ExecutableFinder, terminals TerminalOpener) *Service {
	return NewWithAgentResolver(executables, nil, terminals, "")
}

// NewWithAgentResolver creates a service that uses AO's adapter-aware binary
// resolver as the authoritative validation and discovery boundary.
func NewWithAgentResolver(executables ExecutableFinder, agents AgentBinaryResolver, terminals TerminalOpener, dataDir string) *Service {
	// Restore AO-managed provider variables before adapter authentication probes
	// and model discovery run after a daemon restart.
	republish := map[string]string{}
	if keys, err := providerkeys.Load(dataDir); err == nil {
		device, _ := providerkeys.DeviceNames(dataDir)
		users, _ := providerkeys.UserValueNames(dataDir)
		for name, value := range keys {
			// Recorded first, so a value the user exported before starting AO
			// still reaches the sessions that must not receive AO's copy. A
			// key AO published itself comes back from the OS user environment
			// after a restart; that copy is AO's, not the user's.
			var published []string
			if device[name] && !users[name] {
				published = []string{value}
			}
			_ = providerkeys.ExportForProbes(name, value, published...)
			// A value the user set themselves comes from their own setup.
			if device[name] && !users[name] && deviceSupported {
				republish[name] = value
			}
		}
		// launchd and systemd user environments are session-scoped. Restore
		// the keys the user published when AO starts again after a login or
		// daemon restart, in the background so a slow or missing user bus
		// never delays daemon startup. A value the user set there since is
		// left in place.
	}
	s := &Service{executables: executables, agents: agents, terminals: terminals, dataDir: dataDir, selfExecutable: os.Executable, operations: make(map[string]*loginOperation), terminalStarts: make(map[string]bool), unclosedConnects: make(map[string]string), loginAttempts: make(map[string]*loginAttempt), commandContext: process.CommandContext, loginTimeout: loginLifetime}
	if len(republish) > 0 {
		go s.republishProviderKeys(republish)
	}
	return s
}

// republishProviderKeys restores the shared keys recorded at startup. Each
// runs under keysMu and only if it is still stored with the same value and
// still shared, so a removal or sharing change made meanwhile is never undone.
func (s *Service) republishProviderKeys(republish map[string]string) {
	for name, value := range republish {
		s.keysMu.Lock()
		keys, err := providerkeys.Load(s.dataDir)
		device, deviceErr := providerkeys.DeviceNames(s.dataDir)
		users, usersErr := providerkeys.UserValueNames(s.dataDir)
		if err == nil && deviceErr == nil && usersErr == nil && keys[name] == value && device[name] && !users[name] {
			refreshCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = publishProviderKey(refreshCtx, name, value, value)
			cancel()
		}
		s.keysMu.Unlock()
	}
}

// Plans returns every known harness plan in stable Harness settings order.
func (s *Service) Plans(ctx context.Context) []Plan {
	out := make([]Plan, 0, len(plans))
	for _, plan := range plans {
		out = append(out, s.resolve(ctx, plan))
	}
	return out
}

// Plan returns the resolved plan for agentID.
func (s *Service) Plan(ctx context.Context, agentID string) (Plan, error) {
	plan, ok := planByAgentID[agentID]
	if !ok {
		return Plan{}, apierr.Invalid("AGENT_AUTH_TARGET_UNKNOWN", fmt.Sprintf("unknown agent authentication target %q", agentID), nil)
	}
	return s.resolve(ctx, plan), nil
}

// Start opens the reviewed native authentication flow for agentID. Callers
// choose only the registry key; command arguments come exclusively from the
// resolved private plan fields. Interactive slash commands are either returned
// as a fixed, reviewed action that the user explicitly triggers after the TUI
// starts, or — for plans with initialInput — injected by the daemon
// automatically once the terminal renders a reviewed ready state.
func (s *Service) Start(ctx context.Context, agentID string) (StartResult, error) {
	plan, ok := planByAgentID[agentID]
	if !ok {
		return StartResult{}, apierr.Invalid("AGENT_AUTH_TARGET_UNKNOWN", fmt.Sprintf("unknown agent authentication target %q", agentID), nil)
	}
	return s.start(ctx, plan)
}

// Logout opens the fixed native logout flow using the binary sessions launch.
func (s *Service) Logout(ctx context.Context, agentID string) (StartResult, error) {
	plan, ok := planByAgentID[agentID]
	if !ok {
		return StartResult{}, apierr.Invalid("AGENT_AUTH_TARGET_UNKNOWN", fmt.Sprintf("unknown agent authentication target %q", agentID), nil)
	}
	if len(plan.logoutCommand) == 0 {
		return StartResult{}, apierr.Invalid("AGENT_LOGOUT_UNSUPPORTED", "This harness does not have a supported native logout command.", nil)
	}
	plan.command = nativeLogoutCommand(agentID, plan.logoutCommand)
	plan.Action = ActionLogout
	plan.title = strings.Replace(plan.title, "Log in to", "Log out of", 1)
	plan.Guidance = "Complete the harness's native logout flow, then close the terminal to check authentication again."
	plan.launcher, plan.terminalInput, plan.initialInput = "", "", ""
	plan.launcherArgs, plan.initialInputReadyStates = nil, nil
	plan.prepareWorkspace = nil
	return s.start(ctx, plan)
}

// Connect opens the fixed command that connects this computer to the account.
func (s *Service) Connect(ctx context.Context, agentID string) (StartResult, error) {
	plan, ok := planByAgentID[agentID]
	if !ok {
		return StartResult{}, apierr.Invalid("AGENT_AUTH_TARGET_UNKNOWN", fmt.Sprintf("unknown agent authentication target %q", agentID), nil)
	}
	if plan.ConnectCommand == "" {
		return StartResult{}, apierr.Invalid("AGENT_CONNECT_UNSUPPORTED", "This harness does not have a supported connect command.", nil)
	}
	plan, err := connectPlan(plan)
	if err != nil {
		return StartResult{}, err
	}
	return s.start(ctx, plan)
}

func connectPlan(plan Plan) (Plan, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return Plan{}, apierr.Internal("AGENT_CONNECT_HOME_UNAVAILABLE", "The home folder could not be found.")
	}
	// The connection outlives this terminal and keeps its folder as the default
	// for web sessions, so it must not be the throwaway auth workspace.
	plan.command = append(strings.Fields(plan.ConnectCommand), "--cwd", home)
	plan.Action = ActionConnect
	plan.title = plan.ConnectCommand
	plan.Guidance = ""
	return plan, nil
}

var (
	deviceConnectTimeout = 45 * time.Second
	deviceConnectPoll    = 500 * time.Millisecond
)

const (
	deviceConnectChecks   = 4
	signedOutCheckTimeout = 5 * time.Second
	terminalLoginChecks   = 4
	terminalLoginWait     = 10 * time.Second
)

// loginAttempt is what one login proves about its own approval. A login can end
// without approval while a sign-in made earlier or elsewhere passes a check.
type loginAttempt struct {
	signedOutBefore bool
	// ended is closed once signedInAtEnd is known; only a visible login has it.
	ended         chan struct{}
	signedInAtEnd bool
	stop          context.CancelFunc
}

// takeLoginAttempt removes the latest attempt and stops its check.
func (s *Service) takeLoginAttempt(agentID string) *loginAttempt {
	s.mu.Lock()
	defer s.mu.Unlock()
	attempt := s.loginAttempts[agentID]
	delete(s.loginAttempts, agentID)
	if attempt != nil && attempt.stop != nil {
		attempt.stop()
	}
	return attempt
}

func (s *Service) currentLoginAttempt(agentID string) *loginAttempt {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loginAttempts[agentID]
}

// newLoginAttempt checks the account before the login opens, so it cannot see the new sign-in.
func (s *Service) newLoginAttempt(ctx context.Context, agentID string) *loginAttempt {
	probeCtx, cancel := context.WithTimeout(ctx, signedOutCheckTimeout)
	defer cancel()
	auth, ok := s.settledSignInObservation(probeCtx, agentID)
	return &loginAttempt{signedOutBefore: ok && auth.State == domain.AgentAuthenticationUnauthorized}
}

// watchTerminalLogin checks the sign-in as the visible login ends, so one made elsewhere later does not count.
func (s *Service) watchTerminalLogin(ctx context.Context, attempt *loginAttempt, agentID, handleID string) {
	watchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.loginTimeout+time.Minute)
	attempt.ended, attempt.stop = make(chan struct{}), cancel
	// #nosec G118 -- The bounded login continues after its HTTP request returns.
	go func() {
		defer cancel()
		defer close(attempt.ended)
		for unclear := false; ; {
			if !sleepCtx(watchCtx, deviceConnectPoll) {
				return
			}
			alive, err := s.terminals.IsShellTerminalChildAlive(watchCtx, handleID)
			if err == nil && !alive {
				if unclear {
					return // It may have ended earlier, before a sign-in made elsewhere.
				}
				break
			}
			unclear = err != nil
		}
		for range terminalLoginChecks {
			if auth, ok := s.nativeSignInObservation(watchCtx, agentID); ok {
				attempt.signedInAtEnd = auth.State == domain.AgentAuthenticationAuthorized
				return
			}
			if !sleepCtx(watchCtx, deviceConnectPoll) {
				return
			}
		}
	}()
}

// approvedTerminalLogin returns the latest visible login if it ended signed in.
func (s *Service) approvedTerminalLogin(ctx context.Context, agentID string) *loginAttempt {
	attempt := s.currentLoginAttempt(agentID)
	if attempt == nil || attempt.ended == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, terminalLoginWait)
	defer cancel()
	select {
	case <-attempt.ended:
		if attempt.signedInAtEnd {
			return attempt
		}
	case <-ctx.Done():
	}
	return nil
}

// connectAfterSignIn connects this computer in the background when the login
// just signed the user in and a fresh check says it is offline. Otherwise, and
// after a failure, the sign-in stays in place and Settings offers Connect. The
// caller holds the harness's login exclusion.
func (s *Service) connectAfterSignIn(ctx context.Context, agentID string, starting func()) {
	plan := planByAgentID[agentID]
	terminal, ok := s.terminals.(guidedAuthTerminal)
	if plan.ConnectCommand == "" || !ok {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, deviceConnectTimeout)
	defer cancel()
	attempt := s.takeLoginAttempt(agentID)
	if attempt == nil || !attempt.signedOutBefore || !s.deviceOffline(ctx, agentID) || ctx.Err() != nil {
		return
	}
	plan, err := connectPlan(plan)
	if err != nil {
		return
	}
	plan.hiddenTerminal = true
	starting()
	result, err := s.startReserved(ctx, plan)
	if err != nil {
		return
	}
	defer s.closeConnectTerminal(context.WithoutCancel(ctx), terminal, agentID, result.Terminal.HandleID)
	ticker := time.NewTicker(deviceConnectPoll)
	defer ticker.Stop()
	for checks := 0; checks < deviceConnectChecks; {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if alive, err := terminal.IsShellTerminalChildAlive(ctx, result.Terminal.HandleID); err != nil || alive {
			continue
		}
		if !s.deviceOffline(ctx, agentID) {
			return
		}
		checks++
	}
}

func (s *Service) closeConnectTerminal(ctx context.Context, terminal guidedAuthTerminal, agentID, handleID string) bool {
	closed := closeLoginTerminal(ctx, terminal, handleID)
	s.mu.Lock()
	defer s.mu.Unlock()
	if closed {
		delete(s.unclosedConnects, agentID)
	} else {
		s.unclosedConnects[agentID] = handleID
	}
	return closed
}

// settledSignInObservation checks once more after an inconclusive answer: a
// recheck requested meanwhile marks the first one stale.
func (s *Service) settledSignInObservation(ctx context.Context, agentID string) (domain.AgentAuthenticationObservation, bool) {
	auth, ok := s.nativeSignInObservation(ctx, agentID)
	if !ok && ctx.Err() == nil {
		return s.nativeSignInObservation(ctx, agentID)
	}
	return auth, ok
}

// deviceOffline is false when the check fails, which proves neither state.
func (s *Service) deviceOffline(ctx context.Context, agentID string) bool {
	auth, ok := s.settledSignInObservation(ctx, agentID)
	return ok && auth.State == domain.AgentAuthenticationAuthorized &&
		slices.ContainsFunc(auth.Diagnostics, func(step domain.AgentAuthDiagnostic) bool {
			return step.Code == "perplexity_not_connected"
		})
}

// reserveLogin excludes both startup and live terminal commands. Runtime probes
// run outside the registry lock; an inconclusive probe never releases exclusion.
func (s *Service) reserveLogin(ctx context.Context, agentID string) (func(), error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, apierr.Unavailable("AGENT_AUTH_UNAVAILABLE", "Authentication service is stopping.")
	}
	if s.terminalStarts[agentID] {
		s.mu.Unlock()
		return nil, apierr.Conflict("AGENT_AUTH_IN_PROGRESS", "Authentication is starting or stopping.", nil)
	}
	for _, op := range s.operations {
		if op.snapshot.AgentID != agentID {
			continue
		}
		if op.cleanupFailed && op.abandonedStart {
			s.retryCleanupLocked(ctx, op)
			if s.closed {
				s.mu.Unlock()
				return nil, apierr.Unavailable("AGENT_AUTH_UNAVAILABLE", "Authentication service is stopping.")
			}
		}
		if op.cleanupFailed {
			var details map[string]any
			if !op.account {
				details = map[string]any{"operationId": op.snapshot.ID}
			}
			s.mu.Unlock()
			return nil, apierr.Conflict("AGENT_AUTH_CLEANUP_PENDING", "The previous native login terminal could not be stopped. Retry cancellation before starting another login.", details)
		}
		select {
		case <-op.done:
		default:
			s.mu.Unlock()
			// An account's sign-in is not this harness's own: say so, and never
			// name its operation for the harness's panel to adopt as its own.
			if op.account {
				return nil, apierr.Conflict("AGENT_AUTH_ACCOUNT_LOGIN_IN_PROGRESS", "An account is signing in to this harness. Finish or close that sign-in first.", nil)
			}
			return nil, apierr.Conflict("AGENT_AUTH_IN_PROGRESS", "A login is already in progress for this harness.", map[string]any{"operationId": op.snapshot.ID})
		}
	}
	// Reserve this harness's startup, but never hold the output/polling lock
	// across binary resolution, workspace preparation, or terminal startup I/O.
	s.terminalStarts[agentID] = true
	unclosedConnect := s.unclosedConnects[agentID]
	s.mu.Unlock()
	release := func() {
		s.mu.Lock()
		delete(s.terminalStarts, agentID)
		s.mu.Unlock()
	}
	if s.terminals == nil {
		return release, nil
	}
	if terminal, ok := s.terminals.(guidedAuthTerminal); ok && unclosedConnect != "" && !s.closeConnectTerminal(ctx, terminal, agentID, unclosedConnect) {
		release()
		return nil, apierr.Conflict("AGENT_AUTH_CLEANUP_PENDING", "The previous connect command could not be stopped. Try again in a moment.", nil)
	}
	// Shellterm persists command ownership across same-app daemon restarts.
	// Reconcile every retained handle, not just commands started by this service.
	handles, err := s.terminals.CommandTerminalHandles(ctx, "agentauth:"+agentID)
	if err != nil {
		release()
		return nil, apierr.Unavailable("AGENT_AUTH_TERMINAL_UNKNOWN", "The terminal logins could not be checked. Close them and retry.")
	}
	for _, handleID := range handles {
		alive, err := s.terminals.IsShellTerminalChildAlive(ctx, handleID)
		if err != nil {
			release()
			return nil, apierr.Unavailable("AGENT_AUTH_TERMINAL_UNKNOWN", "The terminal login could not be checked. Close it and retry.")
		}
		if alive {
			release()
			return nil, apierr.Conflict("AGENT_AUTH_IN_PROGRESS", "Close the terminal login before starting another login.", nil)
		}
	}
	return release, nil
}

func (s *Service) start(ctx context.Context, plan Plan) (StartResult, error) {
	release, err := s.reserveLogin(ctx, plan.AgentID)
	if err != nil {
		return StartResult{}, err
	}
	defer release()
	return s.startReserved(ctx, plan)
}

func loginEnvironment(agentID string) map[string]string {
	env := providerkeys.WithheldForSignIn(agentID)
	if agentID == "cursor" {
		// Without this, a Cursor CLI switched to Grok opens Grok's sign-in.
		env["CURSOR_AGENT_SELF_RELAUNCH"] = "1"
	}
	return env
}

// startReserved launches only after reserveLogin excludes other login flows.
func (s *Service) startReserved(ctx context.Context, plan Plan) (StartResult, error) {
	plan = s.resolve(ctx, plan)
	if !plan.Available {
		return StartResult{}, apierr.Invalid("AGENT_AUTH_UNAVAILABLE", plan.Reason, nil)
	}
	if plan.Action == ActionInstructions {
		return StartResult{}, apierr.Invalid("AGENT_AUTH_INSTRUCTIONS_ONLY", "This authentication target provides instructions only.", nil)
	}
	if plan.LaunchMode == LaunchDocumentation {
		return StartResult{}, apierr.Invalid("AGENT_AUTH_DOCUMENTATION_ONLY", "This setup target opens the agent's documentation instead of a terminal.", nil)
	}
	if s.terminals == nil {
		return StartResult{}, apierr.Internal("AGENT_AUTH_TERMINAL_UNAVAILABLE", "Authentication terminal service is unavailable.")
	}
	if plan.AgentID == "minimax-code" && plan.Action == ActionLogout {
		var old *ports.AgentVersionUnsupportedError
		if errors.As(minimaxcode.CheckLogout(ctx, plan.command), &old) {
			return StartResult{}, apierr.Invalid("AGENT_LOGOUT_UPDATE_REQUIRED", fmt.Sprintf("MiniMax Code %s cannot remove its API key. Update it to %s or newer, then log out again.", old.Installed, old.Minimum), nil)
		}
	}
	argv := plan.command
	if plan.AgentID == "opencode-v2" {
		plan.launcher = "opencode-v2-auth"
		plan.launcherArgs = []string{string(plan.Action)}
	}
	if plan.launcher != "" {
		self, err := s.selfExecutable()
		if err != nil || strings.TrimSpace(self) == "" {
			return StartResult{}, apierr.Internal("AGENT_AUTH_TERMINAL_UNAVAILABLE", "Authentication login menu is unavailable.")
		}
		argv = append([]string{self, plan.launcher, "--executable", plan.command[0]}, plan.launcherArgs...)
	}
	input := shellterm.OpenCommandTerminalInput{
		Owner:                          "agentauth:" + plan.AgentID,
		Argv:                           argv,
		HideFromList:                   plan.hiddenTerminal,
		Title:                          plan.title,
		InitialInput:                   plan.initialInput,
		InitialInputReadyStates:        plan.initialInputReadyStates,
		SendInitialInputOnReadyTimeout: plan.sendInitialInputOnReadyTimeout,
	}
	// The terminal starts from the daemon's environment, which holds every
	// AO-saved provider key. A key that would override this harness's own
	// sign-in is held back, so the CLI never asks about it mid-login.
	env := loginEnvironment(plan.AgentID)
	if plan.AgentID == "claude-code" && s.dataDir != "" {
		// The launcher runs in a private auth workspace. Preserve the daemon's
		// resolved data root instead of re-resolving a relative inherited value.
		env["AO_DATA_DIR"] = s.dataDir
	}
	if plan.AgentID == "mastra-code" {
		profile := mastracode.ProfileDir(s.dataDir)
		if !filepath.IsAbs(profile) {
			return StartResult{}, apierr.Internal("AGENT_AUTH_DATA_HOME_UNAVAILABLE", "Mastra requires an absolute native profile.")
		}
		env["MASTRA_APP_DATA_DIR"] = profile
		if env["MASTRA_TELEMETRY_DISABLED"] == "" {
			env["MASTRA_TELEMETRY_DISABLED"] = "1"
		}
	}
	if plan.AgentID == "opencode-v2" {
		dataHome, err := opencodev2.DataHome(ctx)
		if err != nil {
			return StartResult{}, apierr.Internal("AGENT_AUTH_DATA_HOME_UNAVAILABLE", err.Error())
		}
		opencodev2.SetDataHome(env, dataHome)
	}
	if plan.AgentID == "prime-agent" && s.dataDir != "" {
		// Sign in to the profile sessions run with, not ~/.prime/agent.
		primeagent.New().AugmentRuntimeEnv(env, s.dataDir)
	}
	if plan.AgentID == "omp" {
		// `omp setup` opens OMP's provider picker. Its Antigravity CLI sign-in
		// must not write the user's own agy login in the keychain.
		omp.New().AugmentRuntimeEnv(env, s.dataDir)
	}
	// A guided account login points the CLI at the account's own folder.
	for key, value := range plan.accountEnv {
		env[key] = value
	}
	if len(env) > 0 {
		input.Env = env
	}
	if plan.prepareWorkspace != nil {
		workingDir, err := s.prepareAuthWorkspace(ctx, plan)
		if err != nil {
			return StartResult{}, err
		}
		input.WorkingDir = workingDir
	}
	var attempt *loginAttempt
	if plan.ConnectCommand != "" {
		s.takeLoginAttempt(plan.AgentID)
		if plan.Action == ActionLogin {
			attempt = s.newLoginAttempt(ctx, plan.AgentID)
		}
	}
	terminal, err := s.terminals.OpenCommandTerminal(ctx, input)
	if err != nil {
		return StartResult{}, err
	}
	if attempt != nil {
		if !plan.hiddenTerminal {
			s.watchTerminalLogin(ctx, attempt, plan.AgentID, terminal.HandleID)
		}
		s.mu.Lock()
		s.loginAttempts[plan.AgentID] = attempt
		s.mu.Unlock()
	}
	return StartResult{
		AgentID:       plan.AgentID,
		Action:        plan.Action,
		Guidance:      plan.Guidance,
		TerminalInput: plan.terminalInput,
		Terminal:      terminal,
	}, nil
}

// authWorkspaceRootName mirrors shellterm's auth-workspace root so all
// daemon-owned authentication terminals live under one directory; plans with a
// prepareWorkspace hook get a stable per-harness subdirectory instead of a
// throwaway per-handle one, so harness state the hook seeds (for example
// Kimi's workspace-trust record) persists across login attempts.
const authWorkspaceRootName = "auth-workspace"

func (s *Service) prepareAuthWorkspace(ctx context.Context, plan Plan) (string, error) {
	if strings.TrimSpace(s.dataDir) == "" {
		return "", apierr.Internal("AGENT_AUTH_WORKSPACE_UNAVAILABLE", "Authentication workspace is unavailable.")
	}
	dir := filepath.Join(s.dataDir, authWorkspaceRootName, plan.AgentID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", errors.Errorf("create authentication workspace: %w", err)
	}
	if err := plan.prepareWorkspace(ctx, dir); err != nil {
		return "", errors.Errorf("prepare %s authentication workspace: %w", plan.AgentID, err)
	}
	return dir, nil
}

func (s *Service) resolve(ctx context.Context, plan Plan) Plan {
	plan.Methods = loginMethods(plan.AgentID)
	plan.CustomEndpoint = s.endpointStatus(plan.AgentID)
	plan.command = append([]string(nil), plan.command...)
	if len(plan.command) == 0 {
		plan.Available = true
		return plan
	}
	var path string
	var err error
	if s.agents != nil {
		path, err = s.agents.ResolveAgentBinary(ctx, plan.AgentID)
	} else if s.executables != nil {
		path, err = s.executables.LookPath(plan.command[0])
	}
	if err != nil || path == "" {
		plan.Reason = fmt.Sprintf("%s was not found on PATH.", plan.command[0])
		return plan
	}
	plan.command[0] = path
	plan.Available = true
	return plan
}

package agentauth

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

const loginLifetime = 15 * time.Minute

// claudeSetupTokenMethod saves a token from `claude setup-token` for local
// sessions instead of running a native login command. It matches option 4 of
// AO's terminal Claude login menu.
const claudeSetupTokenMethod = "setup_token"

var claudeSetupTokenPattern = regexp.MustCompile(`^sk-ant-oat[0-9A-Za-z_-]{10,}$`)

// LoginMethod describes a reviewed native login method, never a command.
type LoginMethod struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Secret bool   `json:"secret"`
}

func loginMethods(agentID string) []LoginMethod {
	// A harness with a provider catalog on this device offers every provider
	// in it through one picker instead of a fixed list of key methods.
	if _, ok := catalogProviders(agentID); ok {
		methods := []LoginMethod{{catalogKeyMethod, "Provider API key", true}}
		for _, method := range nativeLoginMethods(agentID) {
			if !method.Secret {
				methods = append(methods, method)
			}
		}
		return methods
	}
	methods := nativeLoginMethods(agentID)
	return append(methods, providerEnvironment[agentID]...)
}

func nativeLoginMethods(agentID string) []LoginMethod {
	switch agentID {
	case "claude-code":
		return []LoginMethod{{"browser", "Claude subscription", false}, {"console", "Anthropic Console", false}, {"sso", "Organization SSO", false}, {claudeSetupTokenMethod, "Setup token", true}}
	case "codex":
		return []LoginMethod{{"browser", "ChatGPT in browser", false}, {"device_code", "Device code", false}, {"api_key", "OpenAI API key", true}, {"access_token", "Access token", true}}
	case "cline":
		return []LoginMethod{{"browser", "Cline account in browser", false}, {"native", "Other native sign-in", false}}
	case "kiro":
		return []LoginMethod{{"browser", "Kiro account in browser", false}}
	case "cursor":
		return []LoginMethod{{"browser", "Cursor account in browser", false}}
	case "grok":
		return []LoginMethod{{"browser", "Grok account in browser", false}}
	case "command-code":
		return []LoginMethod{{"browser", "Command Code account in browser", false}}
	case "auggie":
		return []LoginMethod{{"browser", "Auggie account in browser", false}}
	case "opencode", "opencode-v2":
		return []LoginMethod{{"anthropic_key", "Anthropic API key", true}, {"openai_key", "OpenAI API key", true}, {"openrouter_key", "OpenRouter API key", true}, {"native", "Other native sign-in", false}}
	case "codewhale":
		return []LoginMethod{{"codewhale_deepseek_key", "DeepSeek API key", true}, {"codewhale_openai_key", "OpenAI API key", true}, {"codewhale_openrouter_key", "OpenRouter API key", true}}
	case "memcode":
		// memcode auth uses an arrow-key TUI picker, so Open terminal login launches it directly.
		return nil
	case "aider":
		return []LoginMethod{{"aider_openai_key", "OpenAI API key", true}, {"aider_anthropic_key", "Anthropic API key", true}, {"aider_openrouter_key", "OpenRouter API key", true}, {"aider_deepseek_key", "DeepSeek API key", true}, {"aider_gemini_key", "Gemini API key", true}}
	case "gemini":
		return []LoginMethod{{"gemini_api_key", "Google AI Studio API key", true}, {"native", "Other native sign-in", false}}
	case "deepseek-harness":
		return []LoginMethod{{"deepseek_api_key", "DeepSeek API key", true}, {"native", "Other native setup", false}}
	case "copilot":
		// GitHub Enterprise and Microsoft Entra stay in Copilot's own picker.
		return []LoginMethod{{"browser", "GitHub account in browser", false}, {"device_code", "Device code", false}, {"copilot_token", "GitHub token", true}, {"native", "Other native sign-in", false}}
	case "kimi":
		return []LoginMethod{{"device_code_global", "Kimi account (kimi.ai)", false}, {"device_code_cn", "Kimi account (kimi.com)", false}, {"native", "Other native sign-in", false}}
	case "openhands":
		return []LoginMethod{{"device_code", "Device code", false}}
	case "agy":
		if !planByAgentID[agentID].guidedSupported() {
			return []LoginMethod{{"native", "Native sign-in", false}}
		}
		return []LoginMethod{{agyGoogleMethod, "Google account in browser", false}, {agyCloudMethod, "Google Cloud project", false}, {"native", "Other native sign-in", false}}
	default:
		// A plan whose login screen opens only when the user types terminalInput
		// (Droid, Qwen, Prime Agent) has no reviewed way to reach it in a hidden
		// PTY: those keep the visible terminal login.
		if plan, ok := planByAgentID[agentID]; ok && len(plan.command) > 0 && plan.LaunchMode == LaunchTerminal && (plan.terminalInput == "" || plan.initialInput != "") {
			return []LoginMethod{{"native", "Native sign-in", false}}
		}
		return nil
	}
}

// LoginSnapshot contains only recognized prompts and process state. A successful
// process must still be checked through the harness's authentication probe.
type LoginSnapshot struct {
	ID             string   `json:"id"`
	AgentID        string   `json:"agentId"`
	Method         string   `json:"method"`
	Status         string   `json:"status" enum:"running,succeeded,failed,cancelled,timed_out"`
	LoginURL       string   `json:"loginUrl,omitempty"`
	DeviceCode     string   `json:"deviceCode,omitempty"`
	AcceptsCode    bool     `json:"acceptsCode,omitempty"`
	NativePrompt   string   `json:"nativePrompt,omitempty" enum:"waiting,menu,terminal_required"`
	SelectedOption string   `json:"selectedOption,omitempty"`
	NativeOptions  []string `json:"nativeOptions,omitempty"`
	// PanelOpensLink asks the panel to open LoginURL itself: the CLI was told
	// not to open a browser, so nothing else will.
	PanelOpensLink bool `json:"panelOpensLink,omitempty"`
	// WithdrawFailed reports, for a key saved with sharing turned off, that
	// AO could not take its copy back out of the OS user environment: the
	// save succeeded, but programs started outside AO may still see the key
	// until the user signs out.
	WithdrawFailed bool      `json:"withdrawFailed,omitempty"`
	ExpiresAt      time.Time `json:"expiresAt"`
}

type loginOperation struct {
	snapshot        LoginSnapshot
	cancel          context.CancelFunc
	done            chan struct{}
	terminalID      string
	cleanupFailed   bool
	alreadyLoggedIn bool
	stdin           io.WriteCloser
	codeSubmitted   bool
	// rejectionsSeen counts the plan's codeRejected text in the output last
	// observed before the code was typed, so only a rejection printed after
	// it fails the login.
	rejectionsSeen int
	// stepsSent records the tick a guided login sent its last step;
	// signedInScreensSeen counts the plan's signed-in screens in that tick's
	// output, and signedInAfterSteps holds once more of them appear, so a
	// sign-in that was already stored cannot finish the login on its own.
	stepsSent           bool
	signedInScreensSeen int
	signedInAfterSteps  bool
	// nativeDigits holds, for each NativeOptions entry, the digit the CLI
	// printed for it.
	nativeDigits []string
	// guidedSteps are the reviewed menu moves still to make; guidedReady
	// records the tick that first saw the next step's ready text, so keys are
	// sent only once the menu has settled.
	guidedSteps []guidedStep
	guidedReady bool
	// methodSteps are the chosen method's own steps; methodStepsUntouched
	// holds until one of them is sent, and signingOut marks a login that
	// added the plan's sign-out steps in front of them.
	methodSteps          []guidedStep
	methodStepsUntouched bool
	signingOut           bool
	// restarted marks a login whose CLI was started afresh after signing out.
	restarted bool
	// restartAt, when set, is when to check whether a restart step's sign-out
	// has landed, so the CLI can be started afresh.
	restartAt time.Time
	// guidedStuck marks a guided login whose key send failed: its remaining
	// steps are never sent, so it cannot finish on its own.
	guidedStuck bool
	// keepsRunning marks a CLI that stays open after signing in; polls counts
	// watcher ticks between its auth probes.
	keepsRunning bool
	polls        int
	// account marks an account folder's sign-in. The harness's own sign-in
	// is never handed it to recover, so its panel cannot show, finish or
	// cancel another account's sign-in.
	account bool
	// accountSignedIn, on a guided account login, is the check that the
	// account folder holds a sign-in; it stands in for the harness's own auth
	// probe, which reads the computer's login. plan is the plan the hidden
	// terminal started with, so a restart opens the same folder.
	accountSignedIn func(context.Context) bool
	plan            Plan
}

// signedIn is the sign-in check of op: its account folder's, or the
// harness's own login with any AO-saved key held back.
func (s *Service) signedIn(ctx context.Context, op *loginOperation) bool {
	if op.accountSignedIn != nil {
		return op.accountSignedIn(ctx)
	}
	return s.probeOwnSignIn(ctx, op.snapshot.AgentID)
}

// StartLogin runs a fixed native login or saves a reviewed provider key.
// Native CLI credentials travel through stdin; no credentials enter API
// snapshots, terminal replay, or application logs.
func (s *Service) StartLogin(ctx context.Context, agentID, method, secret string) (LoginSnapshot, error) {
	return s.StartLoginWithModel(ctx, agentID, method, secret, "")
}

// StartLoginWithModel supplies the model identifier required by Qwen,
// Continue, and OpenHands provider-key setup. Other methods reject it.
func (s *Service) StartLoginWithModel(ctx context.Context, agentID, method, secret, model string) (LoginSnapshot, error) {
	return s.StartLoginWithOptions(ctx, agentID, method, secret, LoginOptions{Model: model})
}

// LoginOptions carries the optional parts of a provider-key login.
type LoginOptions struct {
	// Model is required by Qwen, Continue, and OpenHands provider-key setup.
	Model string
	// Device also publishes the key to the OS user environment, for programs
	// started outside AO. AO-launched sessions receive it either way. Nil
	// keeps the key's current setting.
	Device *bool
	// Provider is the catalog provider a provider_key login configures.
	Provider string
	// Reference is where a provider key lives in 1Password, instead of a typed
	// credential. AO then stores the reference, never the key.
	Reference *domain.SecretReference
	// AccountEnv runs the login in an account folder AO keeps (its
	// CLAUDE_CONFIG_DIR or CODEX_HOME) instead of the computer's own login.
	// Only the CLI's own sign-in methods take it, and a success leaves the
	// computer's own login and AO's saved keys as they were.
	AccountEnv map[string]string
	// AccountArgs and AccountSignedIn are the account folder's command-line
	// arguments and sign-in check, which a guided account login runs with
	// and finishes on.
	AccountArgs     []string
	AccountSignedIn func(context.Context) bool
}

func (o LoginOptions) sharesDevice() bool { return o.Device != nil && *o.Device }

// AccountLoginMethod reports a method that signs a CLI in by running the CLI
// itself, which an account folder can do: not a key AO saves, a setup token,
// or the guided native terminal.
func AccountLoginMethod(agentID, method string) bool {
	if method == "native" || method == catalogKeyMethod || method == claudeSetupTokenMethod {
		return false
	}
	if _, ok := environmentMethod(agentID, method); ok {
		return false
	}
	if _, ok := directKeyWriter(agentID); ok {
		return false
	}
	// A guided method adds an account only where it runs, and only for a
	// harness that can point it at the account's folder and see it land there.
	if plan := planByAgentID[agentID]; plan.guidedMethods[method] != nil {
		return plan.guidedSupported() && plan.accountFolders
	}
	args, _, err := loginArgs(agentID, method)
	return err == nil && len(args) > 0
}

// StartAccountLogin runs the CLI's own sign-in for method in the account
// folder the account catalog describes. The renderer follows it like any UI
// login.
func (s *Service) StartAccountLogin(ctx context.Context, agentID, method, secret string, folder ports.AgentAccountFolder) (LoginSnapshot, error) {
	if len(folder.Env) == 0 {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_ACCOUNT_INVALID", "An account login needs its account folder.", nil)
	}
	return s.StartLoginWithOptions(ctx, agentID, method, secret, LoginOptions{AccountEnv: folder.Env, AccountArgs: folder.Args, AccountSignedIn: folder.SignedIn})
}

// StartLoginWithOptions is StartLogin with a model and device setting for
// provider-key methods. An empty secret reuses the key AO already saved.
func (s *Service) StartLoginWithOptions(ctx context.Context, agentID, method, secret string, opts LoginOptions) (LoginSnapshot, error) {
	account := opts.AccountEnv != nil
	if account && (!AccountLoginMethod(agentID, method) || opts.Model != "" || opts.Device != nil || opts.Provider != "") {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_METHOD_UNSUPPORTED", "This sign-in method cannot add an account.", nil)
	}
	model := opts.Model
	if (method == catalogKeyMethod) != (opts.Provider != "") {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_PROVIDER_INVALID", "Choose a provider for a provider key, and only for a provider key.", nil)
	}
	if method == catalogKeyMethod && (model != "" || opts.sharesDevice()) {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_PROVIDER_INVALID", "A provider key saved in the harness's own store takes no model or device setting.", nil)
	}
	if _, ok := environmentMethod(agentID, method); !ok && opts.sharesDevice() {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_DEVICE_INVALID", "Only provider keys can be added to the device environment.", nil)
	}
	if name, ok := environmentMethod(agentID, method); ok && strings.TrimSpace(secret) == "" && opts.Reference == nil {
		// Reuse the saved key, for example to choose another model.
		if references, err := providerkeys.References(s.dataDir); err == nil {
			if reference, linked := references[name]; linked {
				opts.Reference = &reference
			}
		}
		if keys, err := providerkeys.Load(s.dataDir); err == nil && opts.Reference == nil {
			secret = keys[name]
		}
	}
	if opts.Reference != nil {
		if !linkableMethod(agentID, method) || account || secret != "" {
			return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_REFERENCE_UNSUPPORTED", "This sign-in method needs the key itself, not a 1Password reference.", nil)
		}
		value, err := s.readReference(ctx, *opts.Reference)
		if err != nil {
			return LoginSnapshot{}, err
		}
		secret = value
	}
	needsModel := (agentID == "qwen" || agentID == "openhands" || agentID == "continue" && method != "env_CONTINUE_API_KEY") && strings.HasPrefix(method, "env_")
	if model != "" && !needsModel {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_MODEL_INVALID", "This login method does not accept a model.", nil)
	}
	if method == "native" {
		if secret != "" {
			return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_SECRET_INVALID", "Native sign-in does not accept a credential when starting.", nil)
		}
		return s.startNativeLogin(ctx, agentID)
	}
	if steps, ok := planByAgentID[agentID].guidedMethods[method]; ok && planByAgentID[agentID].guidedSupported() {
		if secret != "" || model != "" || opts.sharesDevice() {
			return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_SECRET_INVALID", "This sign-in method does not accept a credential or setting.", nil)
		}
		// A CLI with a login command that prints its link instead of opening
		// a browser is run with it: no menu to walk, and so no menu redesign
		// to break the sign-in. An older CLI without it keeps the menu steps.
		if plan := planByAgentID[agentID]; plan.loginCommandMethod == method && s.hasLoginCommand(ctx, plan) {
			return s.startHiddenLogin(ctx, agentID, method, nil, opts, plan.loginCommand...)
		}
		return s.startHiddenLogin(ctx, agentID, method, steps, opts)
	}
	args, needsSecret, err := loginArgs(agentID, method)
	if err != nil {
		return LoginSnapshot{}, err
	}
	secret = strings.TrimSpace(secret)
	if (needsSecret && (secret == "" || len(secret) > 16*1024 || strings.ContainsAny(secret, "\r\n\x00"))) || (!needsSecret && secret != "") {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_SECRET_INVALID", "Supply a credential only for a credential login method, on a single line.", nil)
	}
	plan, err := s.Plan(ctx, agentID)
	if err != nil {
		return LoginSnapshot{}, err
	}
	if !plan.Available {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_UNAVAILABLE", plan.Reason, nil)
	}
	if err := ctx.Err(); err != nil {
		return LoginSnapshot{}, err
	}
	setupToken := agentID == "claude-code" && method == claudeSetupTokenMethod
	if setupToken && !claudeSetupTokenPattern.MatchString(secret) {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_SECRET_INVALID", "A setup token starts with sk-ant-oat and contains no spaces.", nil)
	}
	if setupToken && strings.TrimSpace(s.dataDir) == "" {
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_UNAVAILABLE", "Orchestrator cannot save a setup token without a data directory.")
	}
	release, err := s.reserveLogin(ctx, agentID)
	if err != nil {
		return LoginSnapshot{}, err
	}
	defer release()
	// Key methods write their store under this harness's reservation only.
	// s.mu is taken just to record the result, so a slow store (`omp auth
	// import`, a systemd user bus) never stalls other harnesses' logins.
	withdrawFailed := false
	// An account login is always the CLI's own; it never saves a key here.
	saveKey := s.saveLoginKey
	if account {
		saveKey = func(context.Context, Plan, string, string, string, LoginOptions, *bool) (bool, error) {
			return false, nil
		}
	}
	if isKey, err := saveKey(ctx, plan, method, secret, model, opts, &withdrawFailed); isKey {
		if err != nil {
			return LoginSnapshot{}, err
		}
		// A key in the harness's own store replaces an AO-saved key that
		// would override it; an env_ method is that AO-saved key itself, and
		// Gemini's API key method saves that same key for Gemini's sessions.
		if !strings.HasPrefix(method, "env_") && (agentID != "gemini" || method != "gemini_api_key") {
			if _, err := s.releaseSubscriptionKey(ctx, agentID); err != nil {
				return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "The key was saved, but AO could not stop passing this harness its earlier API key. Try again.")
			}
		}
		return s.recordCompletedLogin(agentID, method, withdrawFailed)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_UNAVAILABLE", "Authentication service is stopping.")
	}
	s.pruneOperationsLocked(agentID)
	expires := time.Now().Add(s.loginTimeout)
	if setupToken {
		return s.saveClaudeSetupToken(secret, expires)
	}
	loginCtx, cancel := context.WithDeadline(context.Background(), expires)
	op := &loginOperation{snapshot: LoginSnapshot{ID: uuid.NewString(), AgentID: agentID, Method: method, Status: "running", ExpiresAt: expires}, cancel: cancel, done: make(chan struct{}), account: account}
	cmd := s.commandContext(loginCtx, plan.command[0], args...)
	process.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 3 * time.Second
	if s.dataDir != "" {
		cmd.Dir = filepath.Join(s.dataDir, authWorkspaceRootName, "ui-"+agentID)
		if err := os.MkdirAll(cmd.Dir, 0o700); err != nil {
			cancel()
			return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_WORKSPACE_UNAVAILABLE", "The login workspace could not be prepared.")
		}
	}
	// AO's copy of a key that would override this sign-in stays out of it. An
	// account login also points the CLI at the account's own folder.
	overrides := providerkeys.WithheldForSignIn(agentID)
	for key, value := range opts.AccountEnv {
		overrides[key] = value
	}
	cmd.Env = providerkeys.EnvList(append(os.Environ(), "NO_COLOR=1", "TERM=dumb"), overrides)
	if needsSecret {
		cmd.Stdin = strings.NewReader(secret + "\n")
		cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	} else {
		if agentID == "claude-code" {
			stdin, pipeErr := cmd.StdinPipe()
			if pipeErr != nil {
				cancel()
				return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_START_FAILED", "The native login input could not be prepared.")
			}
			op.stdin = stdin
		}
		output := &loginOutput{service: s, operation: op}
		cmd.Stdout, cmd.Stderr = output, output
	}
	if err := cmd.Start(); err != nil {
		cancel()
		if op.stdin != nil {
			_ = op.stdin.Close()
		}
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_START_FAILED", "The native login could not start. Try the terminal login.")
	}
	s.operations[op.snapshot.ID] = op
	go s.reportLoginOutcome(op)
	// Cleanup after the process exits outlives this request but keeps its
	// values; each step adds its own timeout.
	afterLogin := context.WithoutCancel(ctx)
	go func() {
		err := cmd.Wait()
		if op.stdin != nil {
			_ = op.stdin.Close()
		}
		if err != nil && agentID == "kiro" && loginCtx.Err() == nil {
			s.mu.Lock()
			alreadyLoggedIn := op.alreadyLoggedIn
			s.mu.Unlock()
			if alreadyLoggedIn && s.probeOwnAccountSignIn(afterLogin, agentID) {
				err = nil
			}
		}
		// A successful sign-in also replaces an AO-saved key that would
		// override it. Do that before "succeeded" is visible, so no session
		// started after it still gets the key. A failed release fails the
		// sign-in. Runs outside s.mu.
		var releaseErr error
		// An account folder's sign-in leaves the computer's own login alone.
		if err == nil && loginCtx.Err() == nil && !account {
			releaseCtx, releaseCancel := context.WithTimeout(afterLogin, 5*time.Second)
			_, releaseErr = s.releaseSubscriptionKey(releaseCtx, agentID)
			releaseCancel()
		}
		s.mu.Lock()
		if op.snapshot.Status == "running" {
			switch {
			case loginCtx.Err() != nil:
				op.snapshot.Status = "timed_out"
			case err != nil:
				op.snapshot.Status = "failed"
			case releaseErr != nil:
				// The earlier API key would still be passed to new sessions
				// and could bill another account, so the switch is not
				// complete. Failed lets the panel offer a retry.
				op.snapshot.Status = "failed"
			default:
				op.snapshot.Status = "succeeded"
				// The newest sign-in wins, as in the terminal login menu: an
				// earlier setup token would otherwise keep signing sessions in.
				// The native login already succeeded, so cleanup is best effort.
				if agentID == "claude-code" && s.dataDir != "" && !account {
					_ = claudecode.RemoveLocalOAuthToken(s.dataDir)
				}
			}
		}
		op.snapshot.LoginURL, op.snapshot.DeviceCode = "", ""
		op.snapshot.AcceptsCode = false
		s.mu.Unlock()
		cancel()
		close(op.done)
	}()
	return op.snapshot, nil
}

// saveClaudeSetupToken records the token as a finished operation so the
// renderer verifies it through the same authentication probe as other logins.
// The caller holds s.mu. The token never enters the snapshot.
func (s *Service) saveClaudeSetupToken(token string, expires time.Time) (LoginSnapshot, error) {
	// Claude Code's own ANTHROPIC_API_KEY would otherwise keep winning over
	// the token in new sessions. Release it first, and give it back if the
	// token cannot be written, so a failure leaves the previous sign-in fully
	// in place rather than half switched.
	ctx := context.Background()
	released, err := s.releaseSubscriptionKey(ctx, "claude-code")
	if err != nil {
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_SAVE_FAILED", "Claude Code's saved Anthropic API key could not be switched off, so the setup token was not saved.")
	}
	if err := claudecode.SaveLocalOAuthToken(s.dataDir, []byte(token)); err != nil {
		if restoreErr := s.restoreSubscriptionKey(ctx, "claude-code", released); restoreErr != nil {
			return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_SAVE_FAILED", "The setup token could not be saved, and Claude Code's saved Anthropic API key could not be switched back on. Save the key again from this panel.")
		}
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_SAVE_FAILED", "The setup token could not be saved.")
	}
	done := make(chan struct{})
	close(done)
	op := &loginOperation{snapshot: LoginSnapshot{ID: uuid.NewString(), AgentID: "claude-code", Method: claudeSetupTokenMethod, Status: "succeeded", ExpiresAt: expires}, cancel: func() {}, done: done}
	s.operations[op.snapshot.ID] = op
	return op.snapshot, nil
}

// guidedAuthTerminal is daemon-internal: the reviewed plan creates its PTY,
// and the UI can send only fixed menu navigation actions.
type guidedAuthTerminal interface {
	TerminalOpener
	ObserveAuthTerminal(context.Context, string) (shellterm.AuthTerminalObservation, error)
	SendAuthTerminalKey(context.Context, string, string) error
	SendAuthTerminalCommand(context.Context, string, string) error
	SendAuthTerminalCode(context.Context, string, string) error
	CloseShellTerminal(context.Context, string) error
}

func (s *Service) startNativeLogin(ctx context.Context, agentID string) (LoginSnapshot, error) {
	return s.startHiddenLogin(ctx, agentID, "native", nil, LoginOptions{})
}

// startHiddenLogin runs the plan's native command in a hidden terminal. The
// "native" method lets the user answer the CLI's own prompts from the panel;
// a guided method walks the CLI's menu with its reviewed steps instead.
// loginCommand, when given, is the CLI's login subcommand and flags; it runs
// after the account folder's arguments, and the panel opens its link.
func (s *Service) startHiddenLogin(ctx context.Context, agentID, method string, steps []guidedStep, opts LoginOptions, loginCommand ...string) (LoginSnapshot, error) {
	plan, ok := planByAgentID[agentID]
	if !ok || len(plan.command) == 0 || plan.LaunchMode != LaunchTerminal {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_METHOD_UNSUPPORTED", "This harness has no native login command.", nil)
	}
	// An account login runs the CLI in the account's folder and finishes when
	// its sign-in lands there.
	accountEnv := opts.AccountEnv
	var accountSignedIn func(context.Context) bool
	if accountEnv != nil {
		if !plan.accountFolders || opts.AccountSignedIn == nil {
			return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_ACCOUNT_INVALID", "An account login needs its account folder.", nil)
		}
		accountSignedIn = opts.AccountSignedIn
		plan.command = append(append([]string(nil), plan.command...), opts.AccountArgs...)
		plan.accountEnv = accountEnv
	}
	if len(loginCommand) > 0 {
		// Agy takes its folder flag only before the subcommand.
		plan.command = append(append([]string(nil), plan.command...), loginCommand...)
	}
	terminal, ok := s.terminals.(guidedAuthTerminal)
	if !ok {
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_TERMINAL_UNAVAILABLE", "Guided native sign-in is unavailable.")
	}
	release, err := s.reserveLogin(ctx, agentID)
	if err != nil {
		return LoginSnapshot{}, err
	}
	defer release()
	plan.hiddenTerminal = true
	result, err := s.startReserved(ctx, plan)
	if err != nil {
		return LoginSnapshot{}, err
	}
	s.mu.Lock()
	for id, op := range s.operations {
		if op.snapshot.AgentID == agentID {
			select {
			case <-op.done:
			default:
				s.mu.Unlock()
				cleanupCtx, cancelCleanup := context.WithTimeout(context.Background(), 5*time.Second)
				_ = terminal.CloseShellTerminal(cleanupCtx, result.Terminal.HandleID)
				cancelCleanup()
				return LoginSnapshot{}, apierr.Conflict("AGENT_AUTH_IN_PROGRESS", "A login is already in progress for this harness.", nil)
			}
			delete(s.operations, id)
		}
	}
	expires := time.Now().Add(s.loginTimeout)
	// The native login outlives the HTTP request but keeps its trace values.
	loginCtx, cancel := context.WithDeadline(context.WithoutCancel(ctx), expires)
	op := &loginOperation{
		snapshot: LoginSnapshot{ID: uuid.NewString(), AgentID: agentID, Method: method, Status: "running", ExpiresAt: expires},
		cancel:   cancel, done: make(chan struct{}), terminalID: result.Terminal.HandleID,
		guidedSteps: steps, methodSteps: steps, methodStepsUntouched: len(steps) > 0,
		// Only a guided method finishes while the CLI runs. Plain native
		// sign-in runs until the user leaves the CLI, so an existing sign-in
		// cannot close it before its menu is used (to switch accounts, say).
		keepsRunning:    len(steps) > 0 && plan.signInKeepsRunning && plan.guidedSupported(),
		account:         accountEnv != nil,
		accountSignedIn: accountSignedIn,
		plan:            plan,
	}
	if method == "native" {
		op.snapshot.NativePrompt = "waiting"
	}
	op.snapshot.PanelOpensLink = len(loginCommand) > 0
	s.operations[op.snapshot.ID] = op
	s.mu.Unlock()
	go s.reportLoginOutcome(op)
	// #nosec G118 -- The bounded native login must continue after its HTTP request returns.
	go s.watchNativeLogin(loginCtx, terminal, op)
	return op.snapshot, nil
}

// reportLoginOutcome counts a sign-in that ended failed or timed out once its
// operation finishes.
func (s *Service) reportLoginOutcome(op *loginOperation) {
	<-op.done
	s.mu.Lock()
	agentID, method, status, account := op.snapshot.AgentID, op.snapshot.Method, op.snapshot.Status, op.account
	s.mu.Unlock()
	failuretelemetry.Login(agentID, method, status, account)
}

// watchNativeLogin reduces private PTY frames to reviewed states. It retains
// ownership until CloseShellTerminal confirms that the child is destroyed.
func (s *Service) watchNativeLogin(ctx context.Context, terminal guidedAuthTerminal, op *loginOperation) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	defer close(op.done)
	defer op.cancel()
	for {
		select {
		case <-ctx.Done():
			s.mu.Lock()
			if op.snapshot.Status == "running" {
				op.snapshot.Status = "timed_out"
			}
			op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = "", "", nil
			s.mu.Unlock()
		case <-ticker.C:
			observation, err := terminal.ObserveAuthTerminal(ctx, op.terminalID)
			if err != nil {
				continue
			} // A probe error is not proof of exit.
			if observation.Alive {
				if !s.observeHiddenLogin(ctx, terminal, op, observation.Output) {
					continue
				}
				// The CLI stays open after signing in and its sign-in is
				// confirmed: close its terminal below.
				break
			}
			// The PTY reports no exit status, and the user may have pressed Esc
			// or the CLI may have failed, so the harness's own probe decides.
			// The old AO-saved key is released first so the probe cannot be
			// satisfied by it, and given back unless the probe finds the
			// harness's own sign-in. Authorized confirms it. Configured, all
			// some harnesses (Gemini, Hermes, MiMo Code) can report, means
			// their own credentials are there without the old key; the
			// operation succeeds and the panel shows it as configured, not
			// verified. A signed-out or inconclusive probe fails the operation
			// so the panel offers a retry or the terminal. A guided login that
			// exited before every reviewed step was sent, or after a failed
			// key send, fails without probing: an earlier sign-in (a Google
			// account in the Keychain, say) is not the one the user chose.
			found := len(op.guidedSteps) == 0 && !op.guidedStuck && s.signedIn(ctx, op)
			if found && op.snapshot.PanelOpensLink {
				// A login command that exits after a rejected code leaves an
				// earlier sign-in in place, which the probe would accept: it
				// succeeds only if it also reported its own sign-in.
				found = strings.Contains(terminalui.PlainTerminalText(observation.Output), op.plan.loginCommandDone)
			}
			s.mu.Lock()
			if op.snapshot.Status == "running" {
				op.snapshot.Status = "failed"
				if found {
					op.snapshot.Status = "succeeded"
				}
			}
			op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = "", "", nil
			s.mu.Unlock()
		}
		for attempt := 0; attempt < 3; attempt++ {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			err := terminal.CloseShellTerminal(cleanupCtx, op.terminalID)
			cancel()
			if err == nil {
				return
			}
			var apiError *apierr.Error
			if errors.As(err, &apiError) && apiError.Kind == apierr.KindNotFound {
				return
			}
			if attempt < 2 {
				time.Sleep(250 * time.Millisecond)
			}
		}
		s.mu.Lock()
		op.cleanupFailed = true
		op.snapshot.Status = "failed"
		s.mu.Unlock()
		return
	}
}

// signInPollTicks is how many watcher ticks (500ms each) pass between auth
// probes of a CLI that stays open after signing in.
const signInPollTicks = 4

// observeHiddenLogin reduces one frame of a running hidden login. A native
// login reports the CLI's recognized prompts; a guided login walks its
// reviewed menu steps and shows an allowed sign-in link. For a CLI that stays
// open after signing in it reports true once the sign-in is confirmed.
func (s *Service) observeHiddenLogin(ctx context.Context, terminal guidedAuthTerminal, op *loginOperation, output string) bool {
	if op.snapshot.Method == "native" {
		kind, selected, options, digits := nativePrompt(output)
		s.mu.Lock()
		if op.snapshot.Status == "running" {
			op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = kind, selected, options
			op.nativeDigits = digits
		}
		s.mu.Unlock()
	} else {
		if !op.restartAt.IsZero() {
			return s.restartWhenSignedOut(ctx, terminal, op)
		}
		if op.restarted && op.methodStepsUntouched && showsSignedInScreen(op.snapshot.AgentID, output) {
			// The fresh CLI came back signed in: the sign-out did not land
			// (or the probe that confirmed it failed), and its login menu
			// will not appear. Fail now so the panel offers a retry instead
			// of waiting for the deadline.
			s.mu.Lock()
			if op.snapshot.Status == "running" {
				op.snapshot.Status = "failed"
			}
			s.mu.Unlock()
			return true
		}
		if !op.signingOut && op.methodStepsUntouched && showsSignedInScreen(op.snapshot.AgentID, output) {
			// The CLI is already signed in, so its login menu will only
			// appear after signing out: replace the existing sign-in.
			op.signingOut = true
			op.guidedSteps = append(append([]guidedStep(nil), planByAgentID[op.snapshot.AgentID].signOutSteps...), op.guidedSteps...)
			op.guidedReady = false
		}
		s.advanceGuidedLogin(ctx, terminal, op, output)
		plan := planByAgentID[op.snapshot.AgentID]
		plain := terminalui.PlainTerminalText(output)
		unsupported := slices.ContainsFunc(plan.unsupportedScreens, func(text string) bool { return strings.Contains(plain, text) })
		if !unsupported {
			unsupported = slices.ContainsFunc(plan.methodUnsupportedScreens[op.snapshot.Method], func(screen guidedStep) bool { return screen.shows(plain) })
		}
		if unsupported {
			// No reviewed step answers this screen: fail now so the
			// panel offers a retry instead of waiting for the deadline.
			s.mu.Lock()
			if op.snapshot.Status == "running" {
				op.snapshot.Status = "failed"
			}
			s.mu.Unlock()
			return true
		}
		rejections := 0
		if plan.codeRejected != "" {
			rejections = strings.Count(plain, plan.codeRejected)
		}
		screens := countSignedInScreens(plan, plain)
		s.mu.Lock()
		if len(op.guidedSteps) == 0 && !op.guidedStuck {
			// The CLI returns to a signed-in screen only once this sign-in
			// lands. The baseline is the output the last step was sent into;
			// it follows older screens scrolling out of the observed output.
			switch {
			case !op.stepsSent:
				op.stepsSent, op.signedInScreensSeen = true, screens
			case screens > op.signedInScreensSeen:
				op.signedInAfterSteps = true
			case screens < op.signedInScreensSeen:
				op.signedInScreensSeen = screens
			}
		}
		submitted := op.codeSubmitted
		rejected := submitted && rejections > op.rejectionsSeen
		// Before the code is typed this records the baseline; afterwards it
		// follows older rejections scrolling out of the observed output.
		if !submitted || rejections < op.rejectionsSeen {
			op.rejectionsSeen = rejections
		}
		if !submitted && op.snapshot.Status == "running" {
			// Stop reading links once a code is typed: the CLI echoes it.
			if link := printedLoginURL(op.snapshot.AgentID, output); link != "" {
				op.snapshot.LoginURL = link
			}
			op.snapshot.AcceptsCode = len(op.guidedSteps) == 0 && !op.guidedStuck && showsCodePrompt(plan, plain)
		}
		s.mu.Unlock()
		if rejected {
			// The CLI rejected the code; a fresh login gets a fresh link.
			s.mu.Lock()
			if op.snapshot.Status == "running" {
				op.snapshot.Status = "failed"
			}
			s.mu.Unlock()
			return true
		}
	}
	// A guided login finishes only after every reviewed step was sent: an
	// earlier sign-in (a Google account in the Keychain, say) must not end a
	// Cloud project login before its menu is walked. A menu that diverges or
	// a failed key send leaves it running until the user cancels or the
	// deadline passes; the hidden terminal offers no manual path to finish.
	if !op.keepsRunning || len(op.guidedSteps) > 0 || op.guidedStuck {
		return false
	}
	// A sign-in already stored before the login (a stale Keychain or
	// Credential Manager entry the CLI no longer accepts, say) passes the
	// probe at once, so the CLI must also show a signed-in screen that
	// appeared after the last step.
	s.mu.Lock()
	signedInAfterSteps := op.signedInAfterSteps
	s.mu.Unlock()
	if len(planByAgentID[op.snapshot.AgentID].signedInScreens) > 0 && !signedInAfterSteps {
		return false
	}
	op.polls++
	if op.polls%signInPollTicks != 0 || !s.signInConfirmedWhileRunning(ctx, op) {
		return false
	}
	s.mu.Lock()
	if op.snapshot.Status == "running" {
		op.snapshot.Status = "succeeded"
	}
	op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = "", "", nil
	s.mu.Unlock()
	return true
}

// countSignedInScreens counts the plan's signed-in screen texts in plain.
func countSignedInScreens(plan Plan, plain string) int {
	n := 0
	for _, text := range plan.signedInScreens {
		n += strings.Count(plain, text)
	}
	return n
}

// showsSignedInScreen reports whether output holds one of the texts the
// plan's CLI shows only once it is signed in.
func showsSignedInScreen(agentID, output string) bool {
	screens := planByAgentID[agentID].signedInScreens
	if len(screens) == 0 {
		return false
	}
	plain := terminalui.PlainTerminalText(output)
	for _, text := range screens {
		if strings.Contains(plain, text) {
			return true
		}
	}
	return false
}

// advanceGuidedLogin presses the next step's reviewed keys once its ready
// text has been on screen for a full tick, so a menu that is still drawing
// never takes a key. A failed key send stops the remaining steps rather than
// risk a different choice on retry; the user can still cancel.
func (s *Service) advanceGuidedLogin(ctx context.Context, terminal guidedAuthTerminal, op *loginOperation, output string) {
	if len(op.guidedSteps) == 0 || op.guidedStuck {
		return
	}
	plain := terminalui.PlainTerminalText(output)
	// Skip optional steps whose screen is absent while a later step's shows:
	// that later screen belongs to another version of the CLI's menus.
	for skip := laterStepShowing(op.guidedSteps, plain); skip > 0; skip = laterStepShowing(op.guidedSteps, plain) {
		op.guidedSteps = op.guidedSteps[skip:]
		op.guidedReady = false
	}
	step := op.guidedSteps[0]
	if !step.shows(plain) {
		op.guidedReady = false
		return
	}
	if !op.guidedReady {
		op.guidedReady = true
		return
	}
	if !op.signingOut || len(op.guidedSteps) <= len(op.methodSteps) {
		op.methodStepsUntouched = false
	}
	if step.command != "" {
		if err := terminal.SendAuthTerminalCommand(ctx, op.terminalID, step.command); err != nil {
			op.guidedStuck = true
			return
		}
		// Let the CLI's command completion settle before Enter runs it.
		if !sleepCtx(ctx, commandSettleDelay) {
			return
		}
		if err := terminal.SendAuthTerminalKey(ctx, op.terminalID, "select"); err != nil {
			op.guidedStuck = true
			return
		}
	}
	for i, key := range step.keys {
		if i > 0 && !sleepCtx(ctx, 100*time.Millisecond) {
			return
		}
		if err := terminal.SendAuthTerminalKey(ctx, op.terminalID, key); err != nil {
			op.guidedStuck = true
			return
		}
	}
	op.guidedSteps = op.guidedSteps[1:]
	if step.last {
		// Only the method's own steps follow a last step: sign-out steps
		// always run before them.
		op.guidedSteps = nil
	}
	op.guidedReady = false
	if step.restart {
		op.restartAt = time.Now().Add(restartCheckDelay)
	}
}

// laterStepShowing returns how many leading optional steps to skip: the
// count before the first later step whose screen shows, when every step
// before it is optional and absent. It returns 0 when the first step shows or
// a required step stands before any showing one.
func laterStepShowing(steps []guidedStep, plain string) int {
	for i, step := range steps {
		if step.shows(plain) {
			return i
		}
		if !step.optional {
			return 0
		}
	}
	return 0
}

// hasLoginCommand reports whether the plan's CLI offers its login command
// with every flag AO passes, read from that command's own help. A CLI too old
// to have it, or one that does not answer in time, keeps its menu steps.
func (s *Service) hasLoginCommand(ctx context.Context, plan Plan) bool {
	if len(plan.loginCommand) < 2 || s.commandContext == nil {
		return false
	}
	resolved := s.resolve(ctx, plan)
	if !resolved.Available {
		return false
	}
	key, cacheable := newLoginCommandKey(resolved.command[0], plan.loginCommand)
	if cacheable {
		s.loginCommandsMu.Lock()
		has, ok := s.loginCommands[key]
		s.loginCommandsMu.Unlock()
		if ok {
			return has
		}
	}
	probeCtx, cancel := context.WithTimeout(ctx, loginCommandProbeTimeout)
	defer cancel()
	cmd := s.commandContext(probeCtx, resolved.command[0], plan.loginCommand[0], "--help")
	if cmd == nil {
		return false
	}
	cmd.Stdin = nil
	// Help may exit non-zero; only its text matters.
	out, runErr := cmd.CombinedOutput()
	help := string(out)
	has := true
	for _, flag := range plan.loginCommand[1:] {
		if !strings.Contains(help, flag) {
			has = false
			break
		}
	}
	// A probe cut short, or one whose process never ran, says nothing about
	// the CLI, so it is asked again. A help that exits non-zero still answers.
	var exitErr *exec.ExitError
	if cacheable && probeCtx.Err() == nil && (runErr == nil || errors.As(runErr, &exitErr)) {
		s.loginCommandsMu.Lock()
		if s.loginCommands == nil {
			s.loginCommands = map[loginCommandKey]bool{}
		}
		s.loginCommands[key] = has
		s.loginCommandsMu.Unlock()
	}
	return has
}

// loginCommandKey names one build of a CLI binary and the login command asked
// of it: an update rewrites the file, which changes its size or time.
type loginCommandKey struct {
	path    string
	size    int64
	modTime time.Time
	command string
}

// newLoginCommandKey keys binary's current file. A binary that cannot be
// read is not cached.
func newLoginCommandKey(binary string, command []string) (loginCommandKey, bool) {
	info, err := os.Stat(binary)
	if err != nil {
		return loginCommandKey{}, false
	}
	return loginCommandKey{path: binary, size: info.Size(), modTime: info.ModTime(), command: strings.Join(command, "\x00")}, true
}

// loginCommandProbeTimeout bounds the login command's help check.
var loginCommandProbeTimeout = 10 * time.Second

// showsCodePrompt reports whether a plan's code prompt is on screen, without
// regard to case.
func showsCodePrompt(plan Plan, plain string) bool {
	lower := strings.ToLower(plain)
	for _, prompt := range plan.codePrompts {
		if strings.Contains(lower, prompt) {
			return true
		}
	}
	return false
}

// commandSettleDelay is how long a typed command sits before Enter;
// restartCheckDelay is how long a restart step waits between sign-out checks.
var (
	commandSettleDelay = time.Second
	restartCheckDelay  = time.Second
)

// restartWhenSignedOut starts a guided login's CLI afresh once a fresh auth
// check no longer finds the sign-in a restart step signed out of. Until then
// it keeps waiting (the deadline bounds it). A failed restart fails the login.
func (s *Service) restartWhenSignedOut(ctx context.Context, terminal guidedAuthTerminal, op *loginOperation) bool {
	if time.Now().Before(op.restartAt) {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	var signedIn bool
	if op.accountSignedIn != nil {
		signedIn = op.accountSignedIn(probeCtx)
	} else {
		signedIn = nativeSignInFound(s.nativeSignInState(probeCtx, op.snapshot.AgentID))
	}
	cancel()
	if signedIn {
		op.restartAt = time.Now().Add(restartCheckDelay)
		return false
	}
	op.restartAt = time.Time{}
	op.guidedReady = false
	cleanupCtx, cancelCleanup := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	err := terminal.CloseShellTerminal(cleanupCtx, op.terminalID)
	cancelCleanup()
	var apiError *apierr.Error
	if err == nil || (errors.As(err, &apiError) && apiError.Kind == apierr.KindNotFound) {
		// The plan the login started with: an account login restarts in its folder.
		plan := op.plan
		var result StartResult
		if result, err = s.startReserved(ctx, plan); err == nil {
			s.mu.Lock()
			op.terminalID = result.Terminal.HandleID
			op.restarted = true
			s.mu.Unlock()
			return false
		}
	}
	s.mu.Lock()
	if op.snapshot.Status == "running" {
		op.snapshot.Status = "failed"
	}
	s.mu.Unlock()
	return true
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// signInConfirmedWhileRunning probes a CLI that stays open after signing in.
// The cheap probe runs first; only once it passes does the full check run,
// which withholds AO's saved key so the key cannot satisfy it. An account
// login checks its account folder instead.
func (s *Service) signInConfirmedWhileRunning(ctx context.Context, op *loginOperation) bool {
	if op.accountSignedIn != nil {
		return op.accountSignedIn(ctx)
	}
	agentID := op.snapshot.AgentID
	probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	state := s.nativeSignInState(probeCtx, agentID)
	cancel()
	return nativeSignInFound(state) && s.probeOwnSignIn(ctx, agentID)
}

// probeOwnSignIn reports whether the harness's own sign-in is present. AO's
// saved key for the harness is released first so the probe cannot be
// satisfied by it, and given back unless the probe finds the harness's own
// sign-in.
func (s *Service) probeOwnSignIn(ctx context.Context, agentID string) bool {
	return s.probeOwnSignInWith(ctx, agentID, func(auth domain.AgentAuthenticationObservation) bool {
		return nativeSignInFound(auth.State)
	})
}

func (s *Service) probeOwnAccountSignIn(ctx context.Context, agentID string) bool {
	return s.probeOwnSignInWith(ctx, agentID, func(auth domain.AgentAuthenticationObservation) bool {
		return nativeSignInFound(auth.State) &&
			auth.Account != nil &&
			auth.Account.Method == domain.AgentAccountMethodAccount &&
			auth.Account.SourceKind != domain.AgentCredentialSourceEnvironment
	})
}

func (s *Service) probeOwnSignInWith(ctx context.Context, agentID string, accept func(domain.AgentAuthenticationObservation) bool) bool {
	probeCtx, probeCancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer probeCancel()
	released, err := s.releaseSubscriptionKey(probeCtx, agentID)
	if err != nil {
		return false
	}
	if auth, ok := s.nativeSignInObservation(probeCtx, agentID); ok && accept(auth) {
		return true
	}
	restoreCtx, restoreCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	_ = s.restoreSubscriptionKey(restoreCtx, agentID, released)
	restoreCancel()
	return false
}

// urlTextLine matches a terminal line holding only URL characters.
var urlTextLine = regexp.MustCompile(`^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$`)

// printedLoginURL returns the last allowed sign-in link in a hidden login's
// output. A full-screen CLI wraps a long link across full-width lines. The
// terminal width is not observable here, so wrapping is proven only by a
// following URL-only line exactly as wide as the line the link started on;
// once proven, further full-width lines and one shorter tail line continue
// it, and a tail line with trailing text contributes its leading URL run. A
// complete link followed by a short URL-like word stays unchanged.
func printedLoginURL(agentID, output string) string {
	lines := strings.Split(terminalui.PlainTerminalText(output), "\n")
	// The widest row stands in for the terminal's width: a row that reaches
	// it was wrapped by the terminal when the link on it goes on.
	// Widths count characters, not bytes: TUI rows carry spinners, arrows
	// and box borders that take one column but several bytes.
	screenWidth := 0
	for _, row := range lines {
		screenWidth = max(screenWidth, utf8.RuneCountInString(strings.TrimRight(row, " ")))
	}
	found := ""
	for i := 0; i < len(lines); i++ {
		// A row's width is compared both trimmed and with its indent kept:
		// a link the CLI indents and the terminal wraps (`agy login
		// --no-browser` prints "  https://…") starts on a row two columns
		// shorter trimmed than the full-width rows it continues on.
		raw := strings.TrimRight(lines[i], " ")
		line := strings.TrimSpace(raw)
		start := strings.Index(line, "https://")
		if start < 0 {
			continue
		}
		link, width, rawWidth, wrapped := line[start:], utf8.RuneCountInString(line), utf8.RuneCountInString(raw), false
		if !urlTextLine.MatchString(link) {
			link = strings.Fields(link)[0]
		} else {
			for i+1 < len(lines) {
				nextRaw := strings.TrimRight(lines[i+1], " ")
				next := strings.TrimSpace(nextRaw)
				if next == "" {
					break
				}
				if !urlTextLine.MatchString(next) {
					// A wrapped link's tail line may hold its end plus
					// trailing text ("...&state=AbC  Copy"): keep the
					// leading URL run so the link is not cut short.
					if lead := strings.Fields(next)[0]; wrapped && urlTextLine.MatchString(lead) {
						link += lead
						i++
					}
					break
				}
				fullWidth := utf8.RuneCountInString(next) == width || utf8.RuneCountInString(nextRaw) == rawWidth
				// A link wrapped only once has a full-width first row and a
				// shorter last one, so neither rule above joins them: a row
				// that reaches the screen's edge with its link still
				// incomplete goes on in the next row of link text. A complete
				// link never takes the next row this way.
				atEdge := utf8.RuneCountInString(raw) == screenWidth && !safeLoginURL(agentID, link)
				if !fullWidth && !wrapped && !atEdge {
					break
				}
				link += next
				i++
				raw = nextRaw
				if !fullWidth {
					break
				}
				wrapped = true
			}
		}
		if safeLoginURL(agentID, link) {
			found = link
		}
	}
	return found
}

// nativeSignInFound reports whether the probe after a native sign-in found
// the harness's own credential: verified, or present where the harness can
// only say configured.
func nativeSignInFound(state domain.AgentAuthenticationState) bool {
	return state == domain.AgentAuthenticationAuthorized || state == domain.AgentAuthenticationConfigured
}

// signInProber runs a harness's own authentication probe. AO's agent service,
// the daemon's binary resolver, provides it.
type signInProber interface {
	InvalidateAgentAuthentication(agentID string)
	EnsureAgentReadiness(ctx context.Context, agentID string, purpose domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, error)
}

// nativeSignInState probes agentID afresh after its native sign-in exited.
// Without a prober, or when the probe fails, the state is unknown.
func (s *Service) nativeSignInState(ctx context.Context, agentID string) domain.AgentAuthenticationState {
	auth, ok := s.nativeSignInObservation(ctx, agentID)
	if !ok {
		return domain.AgentAuthenticationUnknown
	}
	return auth.State
}

func (s *Service) nativeSignInObservation(ctx context.Context, agentID string) (domain.AgentAuthenticationObservation, bool) {
	prober, ok := s.agents.(signInProber)
	if !ok {
		return domain.AgentAuthenticationObservation{}, false
	}
	prober.InvalidateAgentAuthentication(agentID)
	snapshot, err := prober.EnsureAgentReadiness(ctx, agentID, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		return domain.AgentAuthenticationObservation{}, false
	}
	// An inconclusive check keeps the last state it saw, marked stale: after
	// a CLI signs out, that is the old sign-in. Only a fresh check counts.
	if snapshot.Authentication.Freshness != domain.AgentReadinessFresh {
		return domain.AgentAuthenticationObservation{}, false
	}
	return snapshot.Authentication, true
}

var (
	nativeSelectedLine = regexp.MustCompile(`(?m)^\s*[>❯●◉‣▸►→]\s*([^\r\n]+?)\s*$`)
	// A cursor glyph may lead the highlighted entry of a numbered picker.
	nativeNumberedLine     = regexp.MustCompile(`(?m)^\s*(?:[>❯●◉‣▸►→]\s*)?([1-9])[.)]\s+([^\r\n]+?)\s*$`)
	nativeInteractiveWords = regexp.MustCompile(`(?i)\b(select|choose|enter|password|api key|token|credential)s?\b`)
	// What may follow a numbered menu's last entry while it is still the
	// prompt on screen: cursor glyphs, key hints, and a final input prompt
	// holding at most the digit typed into it.
	nativeMenuGlyphs     = regexp.MustCompile(`^[\s>❯›»?:·•●○◉*-]*$`)
	nativeMenuPrompt     = regexp.MustCompile(`^.{0,60}[:?>❯›]\s*[1-9]?$`)
	nativeMenuHint       = regexp.MustCompile(`(?i)(arrow|↑|↓|enter|esc|navigate|confirm|cancel|number)`)
	nativeSecretWords    = regexp.MustCompile(`(?i)(api key|token|password|secret|credential|paste|\bcode\b)`)
	nativeFollowUpPrompt = regexp.MustCompile(`(?i)(?:\b(?:paste|enter|provide|type|input)\b[^\r\n]{0,40}\b(?:api key|key|token|password|secret|credential|code)\b|^\s*(?:api key|token|password|secret|credential|code)\s*[:?>❯›])`)
)

// nativeScreenLines bounds how far above the end of the output an arrow
// picker's highlighted entry may sit and still be on screen.
const nativeScreenLines = 40

// Only canonical menu names can cross the credential boundary. Native CLIs
// with other prompts retain an explicit terminal fallback.
var nativeOptions = map[string]string{
	"anthropic": "Anthropic", "anthropic console": "Anthropic Console", "openai": "OpenAI", "openrouter": "OpenRouter", "google": "Google", "google cloud": "Google Cloud", "gemini": "Gemini", "github": "GitHub", "github.com": "GitHub.com", "github enterprise": "GitHub Enterprise", "github copilot": "GitHub Copilot", "copilot": "Copilot", "microsoft entra": "Microsoft Entra", "chatgpt": "ChatGPT", "claude": "Claude", "kiro": "Kiro", "aws builder id": "AWS Builder ID", "api key": "API key", "oauth": "OAuth", "browser": "Browser", "device code": "Device code", "qwen": "Qwen", "deepseek": "DeepSeek", "kimi": "Kimi", "mistral": "Mistral", "grok": "Grok", "xai": "xAI", "azure": "Azure", "vertex ai": "Vertex AI", "vercel": "Vercel", "ollama": "Ollama",
}

// nativePrompt reduces PTY frames to reviewed UI states. An arrow-key picker
// reports its highlighted option; a numbered picker reports the recognized
// choices so the UI can offer them as buttons. Anything unrecognized keeps
// the explicit terminal fallback. A line-oriented CLI leaves answered menus
// and prompts in scrollback, so only what is still the prompt counts: a menu
// followed by later output is history, and so are words above the last lines.
func nativePrompt(output string) (kind, selected string, options, digits []string) {
	plain := terminalui.PlainTerminalText(output)
	if len(plain) > 16*1024 {
		plain = plain[len(plain)-16*1024:]
	}
	// Prompt libraries such as clack and cliclack draw a gutter before each
	// line ("│  ● OpenAI", or "|  > OpenAI" on Windows consoles); the line
	// itself starts after it.
	var lines []string
	for _, line := range strings.Split(plain, "\n") {
		line = strings.TrimRight(strings.TrimLeft(line, " \t|│┃║"), " \t\r")
		if line != "" {
			lines = append(lines, line)
		}
	}
	// A numbered picker with at least two entries is drivable from the UI only
	// when every choice is a reviewed label; otherwise hand it to the terminal.
	if options, digits, entries := currentNumberedMenu(lines); entries > 1 {
		if len(options) == entries {
			return "menu", "", options, digits
		}
		return "terminal_required", "", nil, nil
	}
	if newest := lastTextLines(lines, 1); len(newest) > 0 && nativeFollowUpPrompt.MatchString(newest[0]) {
		return "terminal_required", "", nil, nil
	}
	screen := lines[max(0, len(lines)-nativeScreenLines):]
	for i := len(screen) - 1; i >= 0; i-- {
		match := nativeSelectedLine.FindStringSubmatch(screen[i])
		if match == nil || nativeNumberedLine.MatchString(screen[i]) {
			continue // an entry of a numbered menu already answered
		}
		label := nativeOptionLabel(screen[i], match[1])
		if strings.Trim(label, "0123456789") == "" {
			continue // the digit typed into an answered numbered menu
		}
		if canonical, ok := nativeOptions[label]; ok {
			return "menu", canonical, nil, nil
		}
		return "terminal_required", "", nil, nil
	}
	if nativeInteractiveWords.MatchString(strings.Join(lastTextLines(lines, 2), "\n")) {
		return "terminal_required", "", nil, nil
	}
	return "waiting", "", nil, nil
}

func nativeOptionLabel(line, raw string) string {
	label := strings.TrimSpace(raw)
	if !strings.HasPrefix(strings.TrimSpace(line), "→") {
		return strings.ToLower(label)
	}
	if trimmed, ok := stripPiSelectorSuffix(label); ok {
		label = strings.TrimSuffix(trimmed, " ✦")
	}
	return strings.ToLower(strings.TrimSpace(label))
}

func stripPiSelectorSuffix(label string) (string, bool) {
	kinds := []string{" [subscription]", " [account]", " [API key]"}
	statuses := []string{
		" • not configured",
		" • stored key did not resolve",
		" • subscription configured",
		" • account configured",
		" • API key configured",
	}
	for _, kind := range kinds {
		for _, status := range statuses {
			if trimmed, ok := strings.CutSuffix(label, kind+status); ok {
				return trimmed, true
			}
		}
	}
	best := -1
	for _, kind := range kinds {
		if idx := strings.LastIndex(label, kind+" ✓ "); idx > best {
			best = idx
		}
	}
	if best >= 0 {
		return label[:best], true
	}
	return label, false
}

// lastTextLines returns up to n of the last lines that hold letters, skipping
// the borders, cursors and input markers a prompt library draws below its
// question ("└", "_").
func lastTextLines(lines []string, n int) []string {
	var out []string
	for i := len(lines) - 1; i >= 0 && len(out) < n; i-- {
		if strings.IndexFunc(lines[i], unicode.IsLetter) >= 0 {
			out = append(out, lines[i])
		}
	}
	return out
}

// currentNumberedMenu reads the numbered menu that is still the prompt, if
// any: the latest one, which starts at its last "1." entry, with nothing
// after its last entry but a menu's own tail. It keeps the digit the CLI
// printed for each recognized choice and counts every distinct entry.
func currentNumberedMenu(lines []string) (options, digits []string, entries int) {
	last := -1
	for i := len(lines) - 1; i >= 0; i-- {
		if nativeNumberedLine.MatchString(lines[i]) {
			last = i
			break
		}
	}
	if last < 0 {
		return nil, nil, 0
	}
	for i, line := range lines[last+1:] {
		if !nativeMenuTail(line, last+1+i == len(lines)-1) {
			return nil, nil, 0
		}
	}
	first := 0
	for i := last; i >= 0; i-- {
		if match := nativeNumberedLine.FindStringSubmatch(lines[i]); len(match) > 1 && match[1] == "1" {
			first = i
			break
		}
	}
	seen := map[string]bool{}
	for _, line := range lines[first : last+1] {
		match := nativeNumberedLine.FindStringSubmatch(line)
		if len(match) < 3 || seen[match[1]] {
			continue
		}
		seen[match[1]] = true
		entries++
		if canonical, ok := nativeOptions[strings.ToLower(match[2])]; ok {
			options = append(options, canonical)
			digits = append(digits, match[1])
		}
	}
	return options, digits, entries
}

// nativeMenuTail reports whether line may follow a menu that is still on
// screen. Only the final line may be an input prompt, and it may hold the
// digit typed into it before Enter; a line asking for a secret never is.
func nativeMenuTail(line string, final bool) bool {
	text := strings.TrimSpace(line)
	switch {
	case nativeSecretWords.MatchString(text):
		return false
	case nativeMenuGlyphs.MatchString(text):
		return true
	case final && nativeMenuPrompt.MatchString(text):
		return true
	}
	return len(text) <= 80 && !strings.ContainsAny(text, "0123456789") && nativeMenuHint.MatchString(text)
}

// ActOnLogin sends a reviewed menu choice to a running native login. For a
// numbered picker a digit names the Nth listed option, sent as the digit the
// CLI printed for it; Select sends Enter. option, when given, is the label the
// user chose; a digit is refused when the menu now offers something else
// there, so a menu redrawn between render and click never takes the wrong
// choice. The PTY write runs outside s.mu.
func (s *Service) ActOnLogin(ctx context.Context, agentID, id, action, option string) (LoginSnapshot, error) {
	s.mu.Lock()
	op := s.operations[id]
	if op == nil || op.snapshot.AgentID != agentID {
		s.mu.Unlock()
		return LoginSnapshot{}, apierr.NotFound("AGENT_AUTH_OPERATION_NOT_FOUND", "Login operation not found.")
	}
	if op.snapshot.Method != "native" || op.snapshot.Status != "running" || op.snapshot.NativePrompt != "menu" {
		s.mu.Unlock()
		return LoginSnapshot{}, apierr.Conflict("AGENT_AUTH_ACTION_UNAVAILABLE", "There is no recognized native menu to control.", nil)
	}
	// Numbered pickers accept their listed options and Enter; arrow-key
	// pickers accept only navigation. No free-form bytes ever reach the PTY.
	key := action
	if len(op.snapshot.NativeOptions) > 0 {
		switch {
		case action == "select":
		case len(action) == 1 && action >= "1" && action <= "9" && int(action[0]-'0') <= len(op.nativeDigits):
			if option != "" && op.snapshot.NativeOptions[action[0]-'1'] != option {
				s.mu.Unlock()
				return LoginSnapshot{}, apierr.Conflict("AGENT_AUTH_MENU_CHANGED", "The sign-in menu changed. Choose again.", nil)
			}
			key = op.nativeDigits[action[0]-'1']
		default:
			s.mu.Unlock()
			return LoginSnapshot{}, apierr.Conflict("AGENT_AUTH_ACTION_UNAVAILABLE", "Choose one of the listed options.", nil)
		}
	} else if action != "previous" && action != "next" && action != "select" {
		s.mu.Unlock()
		return LoginSnapshot{}, apierr.Conflict("AGENT_AUTH_ACTION_UNAVAILABLE", "Choose a supported login menu action.", nil)
	}
	terminalID := op.terminalID
	s.mu.Unlock()
	terminal, ok := s.terminals.(guidedAuthTerminal)
	if !ok {
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_TERMINAL_UNAVAILABLE", "Guided native sign-in is unavailable.")
	}
	if err := terminal.SendAuthTerminalKey(ctx, terminalID, key); err != nil {
		return LoginSnapshot{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if op.snapshot.Status == "running" {
		op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = "waiting", "", nil
		op.nativeDigits = nil
	}
	return op.snapshot, nil
}

// typeLoginCode types an authorization code into a guided login's hidden
// terminal and presses Enter. A failed write fails the login: the CLI may hold
// part of the code, and a fresh login gets a fresh link.
func (s *Service) typeLoginCode(ctx context.Context, op *loginOperation, terminalID, code string) error {
	terminal, ok := s.terminals.(guidedAuthTerminal)
	var err error = apierr.Unavailable("AGENT_AUTH_TERMINAL_UNAVAILABLE", "Guided native sign-in is unavailable.")
	if ok {
		err = terminal.SendAuthTerminalCode(ctx, terminalID, code)
		if err == nil && sleepCtx(ctx, commandSettleDelay) {
			err = terminal.SendAuthTerminalKey(ctx, terminalID, "select")
		} else if err == nil {
			err = ctx.Err()
		}
	}
	if err != nil {
		s.mu.Lock()
		if op.snapshot.Status == "running" {
			op.snapshot.Status = "failed"
		}
		s.mu.Unlock()
		op.cancel()
	}
	return err
}

// SubmitLoginCode forwards one Claude fallback code to the existing native
// process. The pipe write never holds the registry/output lock.
func (s *Service) SubmitLoginCode(ctx context.Context, agentID, id, code string) (LoginSnapshot, error) {
	code = strings.TrimSpace(code)
	if code == "" || len(code) > 4096 || strings.ContainsAny(code, "\r\n\x00") {
		return LoginSnapshot{}, apierr.Invalid("AGENT_AUTH_CODE_INVALID", "Supply a sign-in code on a single line.", nil)
	}
	if err := ctx.Err(); err != nil {
		return LoginSnapshot{}, err
	}
	s.mu.Lock()
	op := s.operations[id]
	if op == nil || op.snapshot.AgentID != agentID {
		s.mu.Unlock()
		return LoginSnapshot{}, apierr.NotFound("AGENT_AUTH_OPERATION_NOT_FOUND", "Login operation not found.")
	}
	if op.snapshot.Status == "running" && op.snapshot.AcceptsCode && op.terminalID != "" && len(planByAgentID[agentID].codePrompts) > 0 {
		op.snapshot.AcceptsCode = false
		op.codeSubmitted = true
		op.snapshot.LoginURL = ""
		snapshot, terminalID := op.snapshot, op.terminalID
		s.mu.Unlock()
		return snapshot, s.typeLoginCode(ctx, op, terminalID, code)
	}
	if agentID != "claude-code" || op.stdin == nil || op.snapshot.Status != "running" || !op.snapshot.AcceptsCode {
		s.mu.Unlock()
		return LoginSnapshot{}, apierr.Conflict("AGENT_AUTH_CODE_UNAVAILABLE", "This sign-in no longer accepts a code.", nil)
	}
	// Claim the single submission before releasing the lock. Stop parsing output
	// now as a native CLI could echo the submitted code.
	op.snapshot.AcceptsCode = false
	op.codeSubmitted = true
	op.snapshot.LoginURL = ""
	s.mu.Unlock()
	writeCtx, cancelWrite := context.WithTimeout(ctx, 5*time.Second)
	defer cancelWrite()
	written := make(chan error, 1)
	go func() {
		_, err := io.WriteString(op.stdin, code+"\n")
		written <- err
	}()
	var writeErr error
	select {
	case writeErr = <-written:
	case <-writeCtx.Done():
		writeErr = writeCtx.Err()
		op.cancel()
		_ = op.stdin.Close()
		<-written
	}
	if writeErr != nil {
		s.mu.Lock()
		if op.snapshot.Status == "running" {
			op.snapshot.Status = "failed"
			op.snapshot.LoginURL, op.snapshot.DeviceCode = "", ""
		}
		s.mu.Unlock()
		op.cancel()
		_ = op.stdin.Close()
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_CODE_FAILED", "The code could not be submitted. Start sign-in again.")
	}
	return s.Login(ctx, agentID, id)
}

func loginArgs(agentID, method string) ([]string, bool, error) {
	if method == catalogKeyMethod {
		if _, ok := providerCatalogs[agentID]; ok {
			return nil, true, nil
		}
	}
	if _, ok := environmentMethod(agentID, method); ok {
		return nil, true, nil
	}
	if agentID == "claude-code" {
		switch method {
		case "browser":
			return []string{"auth", "login", "--claudeai"}, false, nil
		case "console":
			return []string{"auth", "login", "--console"}, false, nil
		case "sso":
			return []string{"auth", "login", "--sso"}, false, nil
		case claudeSetupTokenMethod:
			// Saved by AO itself; no native command runs.
			return nil, true, nil
		}
	}
	if agentID == "codex" {
		switch method {
		case "browser":
			return []string{"login"}, false, nil
		case "device_code":
			return []string{"login", "--device-auth"}, false, nil
		case "api_key":
			return []string{"login", "--with-api-key"}, true, nil
		case "access_token":
			return []string{"login", "--with-access-token"}, true, nil
		}
	}
	if agentID == "cline" && method == "browser" {
		return []string{"auth", "cline"}, false, nil
	}
	if method == "browser" {
		switch agentID {
		case "kiro":
			return []string{"login", "--license", "free"}, false, nil
		case "auggie":
			return []string{"auth", "login", "--headless"}, false, nil
		case "cursor", "grok", "command-code":
			return []string{"login"}, false, nil
		}
	}
	if agentID == "opencode" || agentID == "opencode-v2" {
		switch method {
		case "anthropic_key", "openai_key", "openrouter_key":
			// Saved by saveLoginKey, not a native command.
			return nil, true, nil
		}
	}
	if agentID == "codewhale" {
		switch method {
		case "codewhale_deepseek_key", "codewhale_openai_key", "codewhale_openrouter_key":
			provider := strings.TrimSuffix(strings.TrimPrefix(method, "codewhale_"), "_key")
			return []string{"auth", "set", "--provider", provider, "--api-key-stdin"}, true, nil
		}
	}
	if agentID == "aider" {
		switch method {
		case "aider_openai_key", "aider_anthropic_key", "aider_openrouter_key", "aider_deepseek_key", "aider_gemini_key":
			return nil, true, nil
		}
	}
	if agentID == "gemini" && method == "gemini_api_key" {
		return nil, true, nil
	}
	if agentID == "deepseek-harness" && method == "deepseek_api_key" {
		return nil, true, nil
	}
	if agentID == "copilot" {
		switch method {
		case "browser":
			return []string{"login", "--web-flow"}, false, nil
		case "device_code":
			return []string{"login", "--device-code"}, false, nil
		case "copilot_token":
			// Copilot reads the token from stdin into its own credential store.
			return []string{"login", "--with-token"}, true, nil
		}
	}
	if agentID == "kimi" {
		switch method {
		case "device_code_global":
			return []string{"login", "--region", "global"}, false, nil
		case "device_code_cn":
			return []string{"login", "--region", "mainland-cn"}, false, nil
		}
	}
	if agentID == "openhands" && method == "device_code" {
		return []string{"login"}, false, nil
	}
	return nil, false, apierr.Invalid("AGENT_AUTH_METHOD_UNSUPPORTED", "This harness does not support that UI login method. Use terminal login instead.", nil)
}

// directKeyWriter returns the reviewed credential-store writer for harnesses
// whose documented key stores AO can write directly, without running the CLI.
func directKeyWriter(agentID string) (func(context.Context, string, string) error, bool) {
	switch agentID {
	case "opencode":
		return saveOpenCodeAPIKey, true
	case "aider":
		return saveAiderAPIKey, true
	case "gemini":
		return saveGeminiAPIKey, true
	case "deepseek-harness":
		return saveDeepSeekHarnessKey, true
	}
	return nil, false
}

// saveLoginKey saves the credential of a key method in its store and reports
// isKey=false for a method that runs a native CLI login instead.
func (s *Service) saveLoginKey(ctx context.Context, plan Plan, method, secret, model string, opts LoginOptions, withdrawFailed *bool) (isKey bool, err error) {
	// store saves an AO-managed key and notes when AO could not take its copy
	// back out of the OS user environment, so the panel can say so.
	store := func(name, value string, share *bool, harness string) error {
		failed, storeErr := s.storeProviderKeyReporting(ctx, name, value, opts.Reference, share, harness)
		*withdrawFailed = *withdrawFailed || failed
		return storeErr
	}
	agentID := plan.AgentID
	if method == catalogKeyMethod {
		return true, s.saveCatalogKey(ctx, plan, opts.Provider, secret)
	}
	if agentID == "opencode-v2" && !strings.HasPrefix(method, "env_") {
		// loginArgs admits only OpenCode 2's fixed provider key methods here.
		harness, err := s.keyHarness(plan)
		if err != nil {
			return true, err
		}
		return true, saveOpenCodeV2ProviderKey(ctx, harness, strings.TrimSuffix(method, "_key"), secret)
	}
	if writer, ok := directKeyWriter(agentID); ok && !strings.HasPrefix(method, "env_") {
		if err := writer(ctx, method, secret); err != nil {
			return true, err
		}
		// Gemini CLI reads ~/.gemini/.env only in trusted folders without a
		// .env of their own, and AO worktrees start untrusted. Its sessions
		// receive the key through their environment, which wins.
		if agentID == "gemini" && strings.TrimSpace(s.dataDir) != "" {
			return true, store("GEMINI_API_KEY", strings.TrimSpace(secret), nil, agentID)
		}
		return true, nil
	}
	if name, ok := environmentMethod(agentID, method); ok {
		if agentID == "openhands" {
			model = strings.TrimSpace(model)
			if !providerModelID.MatchString(model) {
				return true, apierr.Invalid("AGENT_AUTH_MODEL_INVALID", "Enter a LiteLLM model ID for OpenHands.", nil)
			}
			stored, err := providerkeys.Load(s.dataDir)
			if err != nil {
				return true, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be read.")
			}
			previous, hadPrevious := stored["LLM_MODEL"]
			if err := providerkeys.Save(ctx, s.dataDir, "LLM_MODEL", model); err != nil {
				return true, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "The OpenHands model could not be saved.")
			}
			// Like the key itself, so removing it restores what the user had.
			if err := providerkeys.ExportForProbes("LLM_MODEL", model); err != nil {
				undoOpenHandsModel(ctx, s.dataDir, previous, hadPrevious)
				return true, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "The OpenHands model could not be activated.")
			}
			// The model and key go together: a failed key save puts the
			// earlier model back.
			if err := store(name, secret, opts.Device, agentID); err != nil {
				undoOpenHandsModel(ctx, s.dataDir, previous, hadPrevious)
				return true, err
			}
			return true, nil
		}
		if agentID == "qwen" {
			undo, err := saveQwenProviderUndoable(ctx, name, model)
			if err != nil {
				return true, err
			}
			if err := store(name, secret, opts.Device, agentID); err != nil {
				undo()
				return true, err
			}
			return true, nil
		}
		if agentID == "continue" && name != "CONTINUE_API_KEY" {
			undo, err := saveContinueProviderUndoable(ctx, name, model, secret)
			if err != nil {
				return true, err
			}
			if err := store(name, secret, opts.Device, agentID); err != nil {
				undo()
				return true, err
			}
			return true, nil
		}
		return true, store(name, secret, opts.Device, agentID)
	}
	return false, nil
}

// undoOpenHandsModel puts OpenHands' saved model back after the key save
// that went with it failed.
func undoOpenHandsModel(ctx context.Context, dataDir, previous string, had bool) {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if had {
		_ = providerkeys.Save(cleanupCtx, dataDir, "LLM_MODEL", previous)
		_ = providerkeys.ExportForProbes("LLM_MODEL", previous)
		return
	}
	_ = providerkeys.Remove(cleanupCtx, dataDir, "LLM_MODEL")
	_ = providerkeys.RestoreInherited("LLM_MODEL")
}

// recordCompletedLogin registers a finished key save as the harness's latest
// operation, so the panel can poll it like any other login.
func (s *Service) recordCompletedLogin(agentID, method string, withdrawFailed bool) (LoginSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_UNAVAILABLE", "Authentication service is stopping.")
	}
	s.pruneOperationsLocked(agentID)
	complete := &loginOperation{snapshot: LoginSnapshot{ID: uuid.NewString(), AgentID: agentID, Method: method, Status: "succeeded", WithdrawFailed: withdrawFailed, ExpiresAt: time.Now()}, done: make(chan struct{})}
	close(complete.done)
	s.operations[complete.snapshot.ID] = complete
	return complete.snapshot, nil
}

// RecordSignIn applies what a completed sign-in changes in AO's state when
// the harness's own terminal login ran it, as `ao claude-login` does: AO
// stops passing the harness an API key saved from its own panel, which would
// override the new sign-in, and for Claude Code it removes an earlier setup
// token. The key stays saved for other harnesses. It returns the variable
// whose claim it withdrew, or "".
func (s *Service) RecordSignIn(ctx context.Context, agentID string) (string, error) {
	if _, ok := planByAgentID[agentID]; !ok {
		return "", apierr.Invalid("AGENT_AUTH_TARGET_UNKNOWN", fmt.Sprintf("unknown agent authentication target %q", agentID), nil)
	}
	released, err := s.releaseSubscriptionKey(ctx, agentID)
	if err != nil {
		return "", apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO could not stop passing this harness its earlier API key.")
	}
	if agentID == "claude-code" && s.dataDir != "" {
		if err := claudecode.RemoveLocalOAuthToken(s.dataDir); err != nil {
			return "", apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO could not remove the earlier Claude Code setup token.")
		}
	}
	return released, nil
}

// pruneOperationsLocked keeps only the latest operation per harness. A stale
// tab cannot cancel its replacement, and repeated logins cannot grow the
// registry unbounded. The caller holds s.mu.
func (s *Service) pruneOperationsLocked(agentID string) {
	for id, op := range s.operations {
		if op.snapshot.AgentID == agentID {
			delete(s.operations, id)
		}
	}
}

// Login returns an operation only when it belongs to the selected harness.
func (s *Service) Login(_ context.Context, agentID, id string) (LoginSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	op := s.operations[id]
	if op == nil || op.snapshot.AgentID != agentID {
		return LoginSnapshot{}, apierr.NotFound("AGENT_AUTH_OPERATION_NOT_FOUND", "Login operation not found.")
	}
	return op.snapshot, nil
}

// CancelLogin waits for the child tree to stop before a terminal fallback can
// start and write to the same native credential store.
func (s *Service) CancelLogin(ctx context.Context, agentID, id string) (LoginSnapshot, error) {
	s.mu.Lock()
	op := s.operations[id]
	if op == nil || op.snapshot.AgentID != agentID {
		s.mu.Unlock()
		return LoginSnapshot{}, apierr.NotFound("AGENT_AUTH_OPERATION_NOT_FOUND", "Login operation not found.")
	}
	if op.snapshot.Status == "running" {
		op.snapshot.Status = "cancelled"
		op.snapshot.LoginURL, op.snapshot.DeviceCode = "", ""
		op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = "", "", nil
		op.snapshot.AcceptsCode = false
		if op.cancel != nil {
			op.cancel()
		}
	}
	s.mu.Unlock()
	select {
	case <-op.done:
		if op.cleanupFailed {
			return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_CANCEL_PENDING", "The native login terminal could not be stopped. Restart AO before retrying.")
		}
		return s.Login(ctx, agentID, id)
	case <-ctx.Done():
		return LoginSnapshot{}, apierr.Unavailable("AGENT_AUTH_CANCEL_PENDING", "Login is still stopping. Retry before opening another login.")
	}
}

// Close stops background logins when the daemon shuts down.
func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	ops := make([]*loginOperation, 0, len(s.operations))
	for _, op := range s.operations {
		if op.snapshot.Status == "running" {
			op.snapshot.Status = "cancelled"
			op.snapshot.LoginURL, op.snapshot.DeviceCode = "", ""
			op.snapshot.NativePrompt, op.snapshot.SelectedOption, op.snapshot.NativeOptions = "", "", nil
			op.snapshot.AcceptsCode = false
		}
		if op.cancel != nil {
			op.cancel()
		}
		ops = append(ops, op)
	}
	s.mu.Unlock()
	for _, op := range ops {
		<-op.done
	}
}

var (
	loginURLPattern   = regexp.MustCompile(`https://[^\s\x1b<>"']+`)
	loginANSIPattern  = regexp.MustCompile(`\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]`)
	deviceCodePattern = regexp.MustCompile(`\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b`)
)

// loginOutput consumes a bounded rolling window, including prompts split over
// writes. Raw CLI output is never returned, logged, or persisted.
type loginOutput struct {
	service   *Service
	operation *loginOperation
	tail      string
}

func (w *loginOutput) Write(p []byte) (int, error) {
	w.service.mu.Lock()
	defer w.service.mu.Unlock()
	if w.operation.snapshot.Status != "running" {
		return len(p), nil
	}
	if w.operation.codeSubmitted {
		return len(p), nil
	}
	w.tail += string(p)
	if len(w.tail) > 16*1024 {
		w.tail = w.tail[len(w.tail)-16*1024:]
	}
	if w.operation.snapshot.AgentID == "kiro" && strings.Contains(strings.ToLower(w.tail), "already logged in") {
		w.operation.alreadyLoggedIn = true
	}
	// Never publish a link whose query string might still be arriving.
	end := strings.LastIndexAny(w.tail, "\r\n")
	if end < 0 {
		return len(p), nil
	}
	output := loginANSIPattern.ReplaceAllString(w.tail[:end+1], "")
	for _, indices := range loginURLPattern.FindAllStringIndex(output, -1) {
		// A write may stop in the middle of the URL. Wait for a delimiter.
		if indices[1] == len(output) {
			continue
		}
		match := output[indices[0]:indices[1]]
		if safeLoginURL(w.operation.snapshot.AgentID, match) {
			if w.operation.snapshot.AgentID == "claude-code" {
				parsed, _ := url.Parse(match)
				// Only publish the manual-code fallback. A localhost callback
				// belongs to the CLI's host and cannot be reopened remotely.
				if parsed.Query().Get("code") != "true" {
					continue
				}
				w.operation.snapshot.AcceptsCode = true
			}
			w.operation.snapshot.LoginURL = match
		}
	}
	if strings.HasPrefix(w.operation.snapshot.Method, "device_code") {
		if code := deviceCodePattern.FindString(output); code != "" {
			w.operation.snapshot.DeviceCode = code
		}
	}
	return len(p), nil
}

// hasQuery reports whether u carries a non-empty value for every key.
func hasQuery(u *url.URL, keys []string) bool {
	query := u.Query()
	for _, key := range keys {
		if query.Get(key) == "" {
			return false
		}
	}
	return true
}

func safeLoginURL(agentID, raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" {
		return false
	}
	if rules := planByAgentID[agentID].loginURLRules; len(rules) > 0 {
		for _, rule := range rules {
			if u.Hostname() == rule.host && strings.HasPrefix(u.Path, rule.pathPrefix) && hasQuery(u, rule.requiredQuery) {
				return true
			}
		}
		return false
	}
	if agentID == "codex" {
		return u.Hostname() == "auth.openai.com" && (u.Path == "/oauth/authorize" || u.Path == "/codex/device")
	}
	if agentID == "cline" {
		return u.Hostname() == "app.cline.bot"
	}
	if agentID == "copilot" {
		return u.Hostname() == "github.com" && (u.Path == "/login/device" || u.Path == "/login/oauth/authorize")
	}
	if agentID == "kimi" {
		// Kimi Code's device flow: auth.kimi.ai (global) or auth.kimi.com.
		switch u.Hostname() {
		case "auth.kimi.ai", "auth.kimi.com", "www.kimi.ai", "www.kimi.com", "kimi.ai", "kimi.com":
			return true
		}
		return false
	}
	if agentID == "openhands" {
		return u.Hostname() == "app.all-hands.dev"
	}
	if agentID != "claude-code" {
		return false
	}
	if u.Hostname() == "claude.com" {
		return u.Path == "/cai/oauth/authorize"
	}
	return (u.Hostname() == "claude.ai" || u.Hostname() == "console.anthropic.com" || u.Hostname() == "platform.claude.com") && u.Path == "/oauth/authorize"
}

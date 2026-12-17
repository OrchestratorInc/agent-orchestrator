// Package cli implements the user-facing ao command. It stays thin: commands
// discover the local daemon, call its loopback HTTP API, and format output.
package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/daemon"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// Execute runs the ao CLI with process stdio.
func Execute() error {
	return executeWithDeps(DefaultDeps(), os.Args[1:])
}

func executeWithDeps(deps Deps, args []string) (err error) {
	var cmd *cobra.Command
	defer func() {
		if err != nil && jsonRequested(cmd, args, err) {
			err = jsonModeError{err}
		}
	}()
	deps = deps.withDefaults()
	// A configured self-hosted agent browser has its own command interface, so
	// `ao browser` must reach it before Cobra parses desktop-only commands
	// (AO also pins its own executable first on session PATHs, so a shell
	// alias or wrapper cannot intercept it there).
	if remote, rest, err := remoteBrowserForward(os.Getenv, args); remote != nil || err != nil {
		if err != nil {
			return err
		}
		return runRemoteBrowserCommand(context.Background(), deps, *remote, rest)
	}
	root, cmdCtx := newRootCommand(deps)
	if err := findUnknownCommand(root, args); err != nil {
		return err
	}
	root.SetArgs(args)
	cmd, err = root.ExecuteC()
	if hint, fromDaemon := findHint(err); fromDaemon {
		err = hintedError{err, cmdCtx.onHost(hint)}
	}
	var ue usageError
	if err != nil && errors.As(err, &ue) {
		(&commandContext{deps: deps}).emitCLIUsageError(context.Background(), args, err)
	}
	var dry dryRunResult
	if errors.As(err, &dry) {
		if dry.allowed {
			return nil
		}
		return exitError{code: exitRefused, err: errors.New(dry.Error())}
	}
	return err
}

// usageError marks a command-line misuse (bad flag, wrong arg count). It lets
// the process entrypoint return exit code 2 for usage errors versus 1 for
// runtime failures, matching the convention CLIs are scripted against.
type usageError struct{ err error }

func (e usageError) Error() string { return e.err.Error() }
func (e usageError) Unwrap() error { return e.err }

// exitDataDirLocked is the exit code of a daemon that gave up waiting for
// another AO process to release its data dir: sysexits EX_TEMPFAIL, since the
// start can succeed once that process exits.
const exitDataDirLocked = 75

const (
	exitNeedsInput     = 3
	exitTimedOut       = 4
	exitRefused        = 5
	exitPendingChanges = 6
)

// quietExitError exits non-zero without a message: the command already printed its result.
type quietExitError struct{ code int }

func (e quietExitError) Error() string { return fmt.Sprintf("exit status %d", e.code) }

type exitError struct {
	code int
	err  error
}

func (e exitError) Error() string { return e.err.Error() }
func (e exitError) Unwrap() error { return e.err }

// exitSchemaNewer is the exit code of a daemon or `ao import` that refused a
// database a newer AO already migrated: sysexits EX_DATAERR, since retrying
// cannot succeed until AO is updated.
const exitSchemaNewer = 65

// ExitCode maps a CLI error to a process exit code. One table holds for every
// command: 0 done, 1 failed, 2 wrong usage, 3 a person must act, 4 still going
// when the wait ended, 5 refused by the caller's grant or agent token, 6 `ao
// plan` found changes to apply, 10 not set up (`ao setup`), 75 another AO
// process owns the data dir, 65 a newer AO already migrated the database. A
// new command uses this table, and a new number needs a new meaning.
func ExitCode(err error) int {
	if err == nil {
		return 0
	}
	var ue usageError
	if errors.As(err, &ue) {
		return 2
	}
	var ee exitError
	if errors.As(err, &ee) {
		return ee.code
	}
	var qe quietExitError
	if errors.As(err, &qe) {
		return qe.code
	}
	if refusedByGrant(err) {
		return exitRefused
	}
	var te taskExitError
	if errors.As(err, &te) {
		return te.code
	}
	if errors.Is(err, datadirlock.ErrLocked) {
		return exitDataDirLocked
	}
	if errors.Is(err, sqlite.ErrSchemaNewer) {
		return exitSchemaNewer
	}
	return 1
}

func refusedByGrant(err error) bool {
	var apiErr apiResponseError
	return errors.As(err, &apiErr) && (apiErr.ErrorBody.Code == "GRANT_REFUSED" || apiErr.ErrorBody.Code == "AGENT_TOKEN_INVALID" || apiErr.ErrorBody.Code == "SERVICE_KEY_FORBIDDEN")
}

// Deps holds the small set of side effects the CLI needs. Tests replace these
// functions without reaching into process-global state.
type Deps struct {
	In  io.Reader
	Out io.Writer
	Err io.Writer

	HTTPClient            *http.Client
	Executable            func() (string, error)
	StartProcess          func(processStartConfig) error
	StartDetached         func(processStartConfig) (startedProcess, error)
	ProcessAlive          func(pid int) bool
	LookPath              func(file string) (string, error)
	ResolveAgentBinary    func(context.Context, string) (string, error)
	CommandOutput         func(ctx context.Context, name string, args ...string) ([]byte, error)
	CommandOutputInDir    func(ctx context.Context, dir, name string, args ...string) ([]byte, error)
	RunInteractiveCommand func(ctx context.Context, name, dir string, args []string, stdin io.Reader, stdout, stderr io.Writer) error
	WithOpenCodeV2Auth    func(context.Context, string, string, string, func() error) error
	ReadSecret            func(io.Reader) ([]byte, error)
	// DoctorGitHubRESTBase lets tests point the doctor GitHub token probe at
	// httptest without mutating package-global state.
	DoctorGitHubRESTBase string
	// DoctorGitLabRESTBase lets tests point the doctor GitLab token probe at
	// httptest without mutating package-global state.
	DoctorGitLabRESTBase string
	// DoctorGitLabHostRESTBase derives the GitLab API base for a self-managed
	// host from AO_GITLAB_ALLOWED_HOSTS. Tests replace it to point per-host
	// probes at httptest.
	DoctorGitLabHostRESTBase func(host string) string
	// OpenAIRESTBase lets tests point the Codex API key check at httptest.
	OpenAIRESTBase string
	Now            func() time.Time
	Sleep          func(time.Duration)
	// PIDMayBeHidden reports whether a failed ProcessAlive check may only mean
	// the daemon's PID is hidden from this process, as in a separate Linux PID
	// namespace, rather than dead. Only then is the run-file's loopback port
	// trusted to vouch for the daemon (probeOwnedDaemon). Left nil, the root
	// command uses the platform default (Linux only); to disable the fallback,
	// supply a func that returns false.
	PIDMayBeHidden func() bool
}

// DefaultDeps returns production dependencies.
func DefaultDeps() Deps {
	return Deps{
		In:                       os.Stdin,
		Out:                      os.Stdout,
		Err:                      os.Stderr,
		HTTPClient:               &http.Client{Timeout: 2 * time.Second},
		Executable:               os.Executable,
		StartProcess:             startProcess,
		StartDetached:            startDetachedProcess,
		ProcessAlive:             processalive.Alive,
		PIDMayBeHidden:           pidMayBeHidden,
		LookPath:                 exec.LookPath,
		CommandOutput:            commandOutput,
		CommandOutputInDir:       commandOutputInDir,
		RunInteractiveCommand:    runInteractiveCommand,
		WithOpenCodeV2Auth:       opencode.WithV2NativeAuth,
		ReadSecret:               readSecret,
		DoctorGitHubRESTBase:     defaultDoctorGitHubRESTBase,
		DoctorGitLabRESTBase:     defaultDoctorGitLabRESTBase,
		DoctorGitLabHostRESTBase: defaultDoctorGitLabHostRESTBase,
		OpenAIRESTBase:           defaultOpenAIRESTBase,
		Now:                      time.Now,
		Sleep:                    time.Sleep,

		ResolveAgentBinary: func(ctx context.Context, name string) (string, error) {
			if name == "claude" {
				return claudecode.ResolveClaudeBinary(ctx)
			}
			return codex.ResolveCodexBinary(ctx)
		},
	}
}

// pidMayBeHidden is true only where a PID namespace can hide a live daemon
// from the CLI. On macOS and Windows a PID that fails the liveness check is
// dead, so a loopback claim must not override it.
func pidMayBeHidden() bool { return runtime.GOOS == "linux" }

func commandOutput(ctx context.Context, name string, args ...string) ([]byte, error) {
	return aoprocess.CommandContext(ctx, name, args...).CombinedOutput()
}

func commandOutputInDir(ctx context.Context, dir, name string, args ...string) ([]byte, error) {
	cmd := aoprocess.CommandContext(ctx, name, args...)
	cmd.Dir = dir
	return cmd.CombinedOutput()
}

func (d Deps) withDefaults() Deps {
	def := DefaultDeps()
	if d.In == nil {
		d.In = def.In
	}
	if d.Out == nil {
		d.Out = def.Out
	}
	if d.Err == nil {
		d.Err = def.Err
	}
	if d.HTTPClient == nil {
		d.HTTPClient = def.HTTPClient
	}
	if d.Executable == nil {
		d.Executable = def.Executable
	}
	if d.StartProcess == nil {
		d.StartProcess = def.StartProcess
	}
	if d.StartDetached == nil {
		d.StartDetached = def.StartDetached
	}
	if d.ProcessAlive == nil {
		d.ProcessAlive = def.ProcessAlive
	}
	if d.PIDMayBeHidden == nil {
		d.PIDMayBeHidden = def.PIDMayBeHidden
	}
	if d.LookPath == nil {
		if d.ResolveAgentBinary == nil {
			d.ResolveAgentBinary = def.ResolveAgentBinary
		}
		d.LookPath = def.LookPath
	}
	if d.CommandOutput == nil {
		d.CommandOutput = def.CommandOutput
	}
	if d.CommandOutputInDir == nil {
		d.CommandOutputInDir = def.CommandOutputInDir
	}
	if d.RunInteractiveCommand == nil {
		d.RunInteractiveCommand = def.RunInteractiveCommand
	}
	if d.WithOpenCodeV2Auth == nil {
		d.WithOpenCodeV2Auth = def.WithOpenCodeV2Auth
	}
	if d.ReadSecret == nil {
		d.ReadSecret = def.ReadSecret
	}
	if d.DoctorGitHubRESTBase == "" {
		d.DoctorGitHubRESTBase = def.DoctorGitHubRESTBase
	}
	if d.DoctorGitLabRESTBase == "" {
		d.DoctorGitLabRESTBase = def.DoctorGitLabRESTBase
	}
	if d.DoctorGitLabHostRESTBase == nil {
		d.DoctorGitLabHostRESTBase = def.DoctorGitLabHostRESTBase
	}
	if d.OpenAIRESTBase == "" {
		d.OpenAIRESTBase = def.OpenAIRESTBase
	}
	if d.Now == nil {
		d.Now = def.Now
	}
	if d.Sleep == nil {
		d.Sleep = def.Sleep
	}
	return d
}

var hostCommands = map[string]bool{
	"task": true, "session": true, "subagent": true, "project": true, "send": true, "orchestrator": true,
	"pr": true, "review": true, "automation": true, "search": true, "artifact": true, "call": true, "actions": true,
	"spawn": true,
}

// NewRootCommand builds a testable root command.
func NewRootCommand(deps Deps) *cobra.Command {
	root, _ := newRootCommand(deps)
	return root
}

func newRootCommand(deps Deps) (*cobra.Command, *commandContext) {
	deps = deps.withDefaults()
	ctx := &commandContext{deps: deps}

	root := &cobra.Command{
		Use:   "ao",
		Short: "Orchestrator",
		Long: "Orchestrator manages the local daemon that supervises parallel coding-agent sessions.\n\n" +
			"Start here:\n" +
			"  ao setup --json                  Get this repository ready: daemon, agent, GitHub, project\n" +
			"  ao task start \"<brief>\" --wait   Hand the project a task and confirm it started\n" +
			"  ao task status <task-id>         Follow it (or ao task wait <task-id>)",
		Version:       VersionString(),
		SilenceUsage:  true,
		SilenceErrors: true,
		PersistentPreRunE: func(cmd *cobra.Command, _ []string) error {
			if ctx.json {
				if reason, refused := jsonRefused[cmd.CommandPath()]; refused {
					return usageError{fmt.Errorf("`%s` does not take --json: %s", cmd.CommandPath(), reason)}
				}
				for _, target := range ctx.jsonTargets {
					*target = true
				}
			}
			if shouldEmitCLIInvocation(cmd) {
				ctx.emitCLIInvoked(cmd.Context(), cmd)
			}
			ctx.fromSession = callerSession()
			if cmd.Flags().Changed("host") && strings.TrimSpace(ctx.host) == "" {
				return usageError{errors.New("--host is empty; pass a machine name or ID from `ao hosts`, or cloud")}
			}
			if ctx.host != "" && os.Getenv(agentTokenEnv) != "" {
				return exitError{code: exitRefused, err: errors.New("--host is refused while " + agentTokenEnv + " is set: it would run as your signed-in account, not as the token")}
			}
			if cmd.Annotations[accountAnnotation] == "true" && os.Getenv(agentTokenEnv) != "" && strings.TrimSpace(os.Getenv(cloudKeyEnv)) == "" && !offlineValidate(cmd) {
				return exitError{code: exitRefused, err: errors.New("`" + cmd.CommandPath() + "` is refused while " + agentTokenEnv + " is set: it would run as your signed-in account, not as the token")}
			}
			if ctx.dryRun && ctx.onCloud() {
				return usageError{errors.New("--dry-run is not available on Orchestrator Cloud")}
			}
			if cmd.Flags().Changed("org") && !ctx.onCloud() && cmd.Annotations[cloudOnlyAnnotation] != "true" {
				return usageError{errors.New("--org applies only with --host cloud")}
			}
			if ctx.host != "" {
				return os.Unsetenv("AO_SESSION_ID")
			}
			return nil
		},
	}
	root.SetIn(deps.In)
	root.SetOut(deps.Out)
	root.SetErr(deps.Err)
	root.CompletionOptions.DisableDefaultCmd = true
	root.PersistentFlags().BoolVar(&ctx.json, "json", false, "Print the result as one JSON value on stdout, and a failure as one JSON error object on stderr")
	// Tag flag-parse failures as usage errors so the entrypoint can exit 2 for
	// misuse versus 1 for runtime failures. Subcommands inherit this func.
	root.SetFlagErrorFunc(func(cmd *cobra.Command, err error) error {
		return usageError{flagParseError{unknownFlagError(cmd, err)}}
	})

	root.AddCommand(newDaemonCommand())
	root.AddCommand(newStartCommand(ctx))
	root.AddCommand(newStopCommand(ctx))
	root.AddCommand(newStatusCommand(ctx))
	root.AddCommand(newServeCommand(ctx))
	root.AddCommand(newServiceCommand(ctx))
	root.AddCommand(newUpdateCommand(ctx))
	root.AddCommand(newSetupCommand(ctx))
	root.AddCommand(newLoginCommand(ctx))
	root.AddCommand(newLogoutCommand(ctx))
	root.AddCommand(newHostsCommand(ctx))
	root.AddCommand(newImagesCommand(ctx))
	root.AddCommand(newValidateCommand(ctx))
	root.AddCommand(newSchemaCommand(ctx))
	root.AddCommand(newPlanCommand(ctx))
	root.AddCommand(newApplyCommand(ctx))
	root.AddCommand(newExportCommand(ctx))
	root.AddCommand(newAdoptCommand(ctx))
	root.AddCommand(newRemoteCommand(ctx))
	root.AddCommand(newRemoteHostAliasCommand(ctx))
	root.AddCommand(newDoctorCommand(ctx))
	root.AddCommand(newTriageCommand(ctx))
	root.AddCommand(newAgentCommand(ctx))
	root.AddCommand(newAccountCommand(ctx))
	root.AddCommand(newSpawnCommand(ctx))
	root.AddCommand(newSendCommand(ctx))
	root.AddCommand(newTaskCommand(ctx))
	root.AddCommand(newReportCommand(ctx))
	root.AddCommand(newFollowUpCommand(ctx))
	root.AddCommand(newWakeCommand(ctx))
	root.AddCommand(newRoutineCommand(ctx))
	root.AddCommand(newArtifactCommand(ctx))
	root.AddCommand(newPreviewCommand(ctx))
	root.AddCommand(newAppCommand(ctx))
	root.AddCommand(newPaneCommand(ctx))
	root.AddCommand(newCloudCommand(ctx))
	root.AddCommand(newRenderCommand(ctx))
	root.AddCommand(newMediaCommand(ctx))
	root.AddCommand(newMCPCommand(ctx))
	root.AddCommand(newSkillsCommand())
	root.AddCommand(newBrowserCommand(ctx))
	root.AddCommand(newComputerCommand(ctx))
	root.AddCommand(newBrowserHostCommand())
	root.AddCommand(newDeviceCommand(ctx))
	root.AddCommand(newHooksCommand(ctx))
	root.AddCommand(newAgentProcessCommand(ctx))
	root.AddCommand(newChatHostCommand())
	root.AddCommand(newUnrealProviderCommand())
	root.AddCommand(newChatBridgeCommand())
	root.AddCommand(newLaunchCommand(ctx))
	root.AddCommand(newPtyHostCommand())
	root.AddCommand(newCodexLoginCommand(ctx))
	root.AddCommand(newClaudeLoginCommand(ctx))
	root.AddCommand(newOpenCodeV2AuthCommand(ctx))
	root.AddCommand(newImportCommand(ctx))
	root.AddCommand(newDevCommand(ctx))
	root.AddCommand(newProjectCommand(ctx))
	root.AddCommand(newSessionCommand(ctx))
	root.AddCommand(newOrchestratorCommand(ctx))
	root.AddCommand(newSubagentCommand(ctx))
	root.AddCommand(newPRCommand(ctx))
	root.AddCommand(newReviewCommand(ctx))
	root.AddCommand(newAutomationCommand(ctx))
	root.AddCommand(newBotCommand(ctx))
	root.AddCommand(newConnectorCommand(ctx))
	root.AddCommand(newSearchCommand(ctx))
	root.AddCommand(newTokenCommand(ctx))
	root.AddCommand(newWhoamiCommand(ctx))
	root.AddCommand(newActionsCommand(ctx))
	root.AddCommand(newCallCommand(ctx))
	root.AddCommand(newCompletionCommand())
	root.AddCommand(newVersionCommand())

	for _, cmd := range root.Commands() {
		if hostCommands[cmd.Name()] {
			cmd.PersistentFlags().StringVar(&ctx.host, "host", "", "Run on one of your account's machines, by `NAME` or ID from ao hosts, or on Orchestrator Cloud with cloud")
			cmd.PersistentFlags().BoolVar(&ctx.dryRun, "dry-run", false, "Say whether this caller may run the command, without running it")
			cmd.PersistentFlags().StringVar(&ctx.org, "org", "", "With --host cloud, the Orchestrator Cloud organization to use, by ID, slug or name (default: the desktop's active organization)")
		}
	}

	return root, ctx
}

type commandContext struct {
	deps Deps
	// host is --host: the account machine this command's daemon calls go to.
	host   string
	hostMu sync.Mutex
	hostID string
	dryRun bool
	dry    *dryRunResult
	cloud  *cloudAccount
	// pendingCloud reuses a session this command already refreshed, once.
	pendingCloud *cloudAccount
	org          string
	fromSession  string
	json         bool
	jsonTargets  []*bool
	// browserResultObserver, when set, receives each successful browser
	// command's structured result; `ao browser batch` uses it to judge steps.
	browserResultObserver func(action string, result map[string]any)
	local                 *localDaemon
	noTaskRoute           bool
}

func shouldEmitCLIInvocation(cmd *cobra.Command) bool {
	commandPath := telemetrymeta.NormalizeCommandPath(cmd.CommandPath())
	if telemetrymeta.IsRoutineInternalCLICommand(commandPath) {
		return false
	}
	switch commandPath {
	// "ao daemon"/"ao start"/"ao serve" are supervisor-driven bootstrapping, and
	// "ao completion"/"ao help" are shell setup and self-documentation.
	// "ao pty-host", "ao browser-host", "ao agent-process", and "ao mcp" are internal runtime
	// processes. None reflect user activity.
	case "ao triage", "ao daemon", "ao start", "ao serve", "ao completion", "ao help", "ao pty-host", "ao chat-host", "ao browser-host", "ao unreal-provider", "ao chat-bridge", "ao codex-login", "ao claude-login", "ao opencode-v2-auth", "ao agent-process", "ao agent-process supervise", "ao mcp":
		return false
	default:
		return true
	}
}

func (c *commandContext) emitCLIInvoked(ctx context.Context, cmd *cobra.Command) {
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	_ = c.postLoopbackJSON(reqCtx, "/internal/telemetry/cli-invoked", map[string]string{
		"command":     cmd.Name(),
		"commandPath": cmd.CommandPath(),
		"actorType":   cliInvocationActorType(cmd),
	})
}

func cliInvocationActorType(cmd *cobra.Command) string {
	if strings.TrimSpace(cmd.CommandPath()) == "ao hooks" {
		return "agent"
	}
	if sessionIDPattern.MatchString(strings.TrimSpace(os.Getenv("AO_SESSION_ID"))) {
		return "agent"
	}
	return "user"
}

func (c *commandContext) emitCLIUsageError(ctx context.Context, args []string, err error) {
	command, commandPath := usageErrorCommand(args)
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	_ = c.postLoopbackJSON(reqCtx, "/internal/telemetry/cli-usage-error", map[string]string{
		"command":     command,
		"commandPath": commandPath,
		"error":       err.Error(),
	})
}

func usageErrorCommand(args []string) (string, string) {
	// Only tokens that match registered subcommands may enter the reported
	// path: anything past the deepest match is user data (session names,
	// prompts, orchestrator names) and must never ride into telemetry.
	current := NewRootCommand(Deps{})
	tokens := []string{"ao"}
	for _, arg := range args {
		if strings.HasPrefix(arg, "-") {
			break
		}
		var next *cobra.Command
		for _, sub := range current.Commands() {
			if sub.Name() == arg || sub.HasAlias(arg) {
				next = sub
				break
			}
		}
		if next == nil {
			break
		}
		tokens = append(tokens, arg)
		current = next
	}
	commandPath := strings.Join(tokens, " ")
	command := "ao"
	if len(tokens) > 1 {
		command = tokens[len(tokens)-1]
	}
	return command, commandPath
}

func usageArgs(validate cobra.PositionalArgs) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if err := validate(cmd, args); err != nil {
			return usageError{err}
		}
		return nil
	}
}

func noArgs(cmd *cobra.Command, args []string) error {
	if err := cobra.ExactArgs(0)(cmd, args); err != nil {
		return usageError{err}
	}
	return nil
}

func atMostOneArg(cmd *cobra.Command, args []string) error {
	if err := cobra.MaximumNArgs(1)(cmd, args); err != nil {
		return usageError{err}
	}
	return nil
}

func newDaemonCommand() *cobra.Command {
	return &cobra.Command{
		Use:    "daemon",
		Short:  "Run the Orchestrator backend daemon",
		Hidden: true,
		Args:   noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return daemon.Run(Version, daemonTaskStatus)
		},
	}
}

// offlineValidate is `ao validate --offline`, which reads only the file.
func offlineValidate(cmd *cobra.Command) bool {
	offline, err := cmd.Flags().GetBool("offline")
	return err == nil && offline && cmd.Name() == "validate"
}

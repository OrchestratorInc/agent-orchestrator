package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

const (
	serviceManagerLaunchd   = "launchd"
	serviceManagerSystemd   = "systemd"
	serviceManagerScheduler = "scheduler"

	// serviceLaunchdLabel, serviceSystemdUnit and serviceScheduledTask name the
	// default service. A service for a non-default AO_DATA_DIR/AO_RUN_FILE gets a
	// suffix, so a dev or sandbox install never replaces the real one.
	serviceLaunchdLabel  = "dev.agent-orchestrator.serve"
	serviceSystemdUnit   = "agent-orchestrator-serve"
	serviceScheduledTask = "agent-orchestrator-serve"

	// serviceMarker is written into every file `ao service install` creates.
	// `uninstall` and a repeat `install` only touch a file that carries it.
	serviceMarker = "Written by `ao service install`. Remove it with `ao service uninstall`."
)

// serviceGOOS is the platform the service commands target; tests override it.
var serviceGOOS = runtime.GOOS

// serviceEnvKeys are carried from the installing shell into the service, so
// the daemon finds the same agents, state and analytics choice it would when
// started by hand. launchd and systemd start services with a minimal PATH.
var serviceEnvKeys = []string{"HOME", "PATH", "AO_DATA_DIR", "AO_RUN_FILE", "AO_PORT", "DO_NOT_TRACK", config.EnvLocalOnly}

var errServiceUnsupported = errors.New("`ao service` is not supported on this platform yet; run `ao serve` from a startup task instead")

type serviceOptions struct {
	port    int
	json    bool
	noWait  bool
	timeout time.Duration
}

// serviceSpec is everything that identifies and defines the service.
type serviceSpec struct {
	Manager string
	Name    string // launchd label, or systemd unit name without ".service"
	File    string
	Args    []string
	Env     map[string]string
}

// serviceStatus is the `ao service ... --json` output. Only add fields.
type serviceStatus struct {
	Manager   string `json:"manager"`
	Name      string `json:"name"`
	File      string `json:"file"`
	Installed bool   `json:"installed"`
	Loaded    bool   `json:"loaded"`
	// ExistingDaemon is set by install when a daemon was already serving
	// this data dir. The service then watches it and starts its own if it
	// stops with the app or crashes.
	ExistingDaemon bool `json:"existingDaemon,omitempty"`
	// Enabled is whether the service starts at login: a systemd unit that is
	// enabled, or a launchd job without a disabled override (left out when
	// launchd does not say). Loaded is the state now.
	Enabled *bool `json:"enabled,omitempty"`
	// Linger is whether systemd keeps this user's services running while the
	// user is logged out (systemd only, when loginctl answers). Without it the
	// service starts at login and stops at logout; LingerFix is the command
	// that turns it on.
	// SelfHostedService is the service file scripts/setup-self-hosted.sh
	// installed on this machine, when there is one.
	SelfHostedService string `json:"selfHostedService,omitempty"`
	// ConflictingUnit is set (systemd only) when the user manager loads a
	// unit of this name from another file; Loaded and Enabled then describe
	// no unit, since that one is not ours.
	ConflictingUnit string `json:"conflictingUnit,omitempty"`
	// ReinstallReason is why install should be run again (systemd only).
	ReinstallReason string        `json:"reinstallReason,omitempty"`
	Linger          *bool         `json:"linger,omitempty"`
	LingerFix       string        `json:"lingerFix,omitempty"`
	Daemon          *daemonStatus `json:"daemon,omitempty"`
}

func newServiceCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "service",
		Short: "Keep `ao serve` running across reboots",
		Long: "Keep the Orchestrator daemon running across logins and reboots, with no sudo.\n\n" +
			"macOS: a launchd user agent in ~/Library/LaunchAgents.\n" +
			"Linux: a systemd --user unit in ~/.config/systemd/user. It runs while you are logged out\n" +
			"only with lingering (`loginctl enable-linger`); install and status report it.\n" +
			"Windows: a Task Scheduler task that starts the daemon when you log on.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, args []string) error { return cmd.Help() },
	}
	cmd.AddCommand(newServiceInstallCommand(ctx), newServiceStatusCommand(ctx), newServiceUninstallCommand(ctx))
	return cmd
}

func newServiceInstallCommand(ctx *commandContext) *cobra.Command {
	opts := serviceOptions{timeout: defaultServeReadyTimeout}
	cmd := &cobra.Command{
		Use:   "install",
		Short: "Install and start a user service that runs `ao serve`",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			// An explicit --port=0 is misuse, not "use AO_PORT".
			if opts.port < 0 || opts.port > 65535 || (opts.port == 0 && cmd.Flags().Changed("port")) {
				return usageError{fmt.Errorf("invalid --port %d: out of range 1-65535", opts.port)}
			}
			if opts.timeout <= 0 {
				return usageError{fmt.Errorf("invalid --timeout %s: must be positive", opts.timeout)}
			}
			if err := applyPortFlag(opts.port); err != nil {
				return err
			}
			st, err := ctx.serviceInstall(cmd.Context(), opts)
			if err != nil {
				return err
			}
			return writeServiceStatus(cmd.OutOrStdout(), st, opts.json, "installed")
		},
	}
	cmd.Flags().IntVar(&opts.port, "port", 0, "Loopback port the service's daemon uses (default: AO_PORT, else 3001)")
	ctx.bindJSON(cmd, &opts.json)
	cmd.Flags().BoolVar(&opts.noWait, "no-wait", false, "Return once the service is loaded, without waiting for the daemon")
	cmd.Flags().DurationVar(&opts.timeout, "timeout", defaultServeReadyTimeout, "How long to wait for the daemon to become ready")
	return cmd
}

func newServiceStatusCommand(ctx *commandContext) *cobra.Command {
	var opts serviceOptions
	cmd := &cobra.Command{
		Use:   "status",
		Short: "Show whether the `ao serve` user service is installed and running",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := ctx.serviceStatus(cmd.Context())
			if err != nil {
				return err
			}
			return writeServiceStatus(cmd.OutOrStdout(), st, opts.json, "")
		},
	}
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func newServiceUninstallCommand(ctx *commandContext) *cobra.Command {
	var opts serviceOptions
	cmd := &cobra.Command{
		Use:   "uninstall",
		Short: "Stop and remove the `ao serve` user service",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := ctx.serviceUninstall(cmd.Context())
			if err != nil {
				return err
			}
			return writeServiceStatus(cmd.OutOrStdout(), st, opts.json, "uninstalled")
		},
	}
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func writeServiceStatus(w io.Writer, st serviceStatus, asJSON bool, action string) error {
	if asJSON {
		return writeJSON(w, st)
	}
	var b strings.Builder
	switch action {
	case "installed":
		fmt.Fprintf(&b, "Orchestrator service installed (%s %s)\n", st.Manager, st.Name)
	case "uninstalled":
		fmt.Fprintf(&b, "Orchestrator service uninstalled (%s %s)\n", st.Manager, st.Name)
	default:
		fmt.Fprintf(&b, "Orchestrator service (%s %s)\n", st.Manager, st.Name)
	}
	fmt.Fprintf(&b, "  file: %s\n  installed: %t\n  loaded: %t\n", st.File, st.Installed, st.Loaded)
	if st.Enabled != nil {
		fmt.Fprintf(&b, "  enabled: %t\n", *st.Enabled)
	}
	if st.ConflictingUnit != "" {
		fmt.Fprintf(&b, "  conflict: the systemd user manager loads %s.service from %s, not from this file; its state is not shown here\n", st.Name, st.ConflictingUnit)
	}
	if st.ReinstallReason != "" {
		fmt.Fprintf(&b, "  note: %s\n", st.ReinstallReason)
	}
	if st.SelfHostedService != "" {
		fmt.Fprintf(&b, "  self-hosted host service: %s\n", st.SelfHostedService)
	}
	if st.Linger != nil {
		fmt.Fprintf(&b, "  linger: %t\n", *st.Linger)
		if !*st.Linger {
			fmt.Fprintf(&b, "  note: without lingering the service starts when you log in and stops when you log out; to keep it running on a headless machine, run: %s\n", st.LingerFix)
		}
	}
	if st.ExistingDaemon {
		b.WriteString("  note: a daemon was already running, so the service watches it and starts its own if it crashes or quits with the app\n")
	}
	if st.Daemon != nil {
		fmt.Fprintf(&b, "  daemon: %s", st.Daemon.State)
		if st.Daemon.Port != 0 {
			fmt.Fprintf(&b, " (pid %d, http://%s:%d)", st.Daemon.PID, config.LoopbackHost, st.Daemon.Port)
		}
		b.WriteString("\n")
	}
	_, err := io.WriteString(w, b.String())
	return err
}

// buildServiceSpec derives the service from the platform, the ao binary and
// the installing shell's environment.
// identity is the canonical non-default data dir and run file ("" for the
// defaults); a non-empty identity gives the service a hashed suffix.
func buildServiceSpec(goos, home, exe string, env map[string]string, port int, identity string) (serviceSpec, error) {
	suffix := ""
	if identity != "" {
		sum := sha256.Sum256([]byte(identity))
		suffix = "-" + hex.EncodeToString(sum[:4])
	}
	args := []string{exe, "serve", "--foreground"}
	if port != 0 {
		args = append(args, "--port", strconv.Itoa(port))
	}
	carried := map[string]string{}
	for _, k := range serviceEnvKeys {
		if v := env[k]; v != "" {
			carried[k] = v
		}
	}
	for k, v := range env {
		if strings.HasPrefix(k, "AO_TELEMETRY_") && v != "" {
			carried[k] = v
		}
	}
	switch goos {
	case "darwin":
		name := serviceLaunchdLabel + suffix
		return serviceSpec{Manager: serviceManagerLaunchd, Name: name, File: filepath.Join(home, "Library", "LaunchAgents", name+".plist"), Args: args, Env: carried}, nil
	case "linux":
		configHome := env["XDG_CONFIG_HOME"]
		if configHome == "" || !filepath.IsAbs(configHome) {
			configHome = filepath.Join(home, ".config")
		}
		name := serviceSystemdUnit + suffix
		return serviceSpec{Manager: serviceManagerSystemd, Name: name, File: filepath.Join(configHome, "systemd", "user", name+".service"), Args: args, Env: carried}, nil
	case "windows":
		localAppData := env["LOCALAPPDATA"]
		if localAppData == "" || !filepath.IsAbs(localAppData) {
			localAppData = filepath.Join(home, "AppData", "Local")
		}
		name := serviceScheduledTask + suffix
		return serviceSpec{Manager: serviceManagerScheduler, Name: name, File: filepath.Join(localAppData, "ao", "service", name+".xml"), Args: args, Env: carried}, nil
	default:
		return serviceSpec{}, errServiceUnsupported
	}
}

func (c *commandContext) currentServiceSpec(port int) (serviceSpec, error) {
	if serviceGOOS != "darwin" && serviceGOOS != "linux" && serviceGOOS != "windows" {
		return serviceSpec{}, errServiceUnsupported
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return serviceSpec{}, fmt.Errorf("resolve home dir: %w", err)
	}
	exe, err := c.deps.Executable()
	if err != nil {
		return serviceSpec{}, fmt.Errorf("resolve ao executable: %w", err)
	}
	if abs, err := filepath.Abs(exe); err == nil {
		exe = abs
	}
	env := envMap(os.Environ())
	if serviceGOOS == "windows" {
		env = upperKeys(env)
	}
	// Store absolute state paths, since the service does not start in this
	// shell's working directory.
	_, dataDir, runFile, err := config.ResolvePaths()
	if err != nil {
		return serviceSpec{}, err
	}
	// Canonical paths (absolute, symlinks resolved), so /tmp and
	// /private/tmp name one service; the defaults name the main one. An
	// explicit override stays in the service env even when it names the
	// default: AO_DATA_DIR also moves the state dir (config.ResolvePaths).
	env["HOME"] = home
	var identity [2]string
	for i, item := range []struct{ key, path, def string }{
		{"AO_DATA_DIR", dataDir, filepath.Join(home, ".ao", "data")},
		{"AO_RUN_FILE", runFile, filepath.Join(home, ".ao", "running.json")},
	} {
		if env[item.key] == "" {
			continue
		}
		path := canonicalPath(item.path)
		env[item.key] = path
		if path != canonicalPath(item.def) {
			identity[i] = path
		}
	}
	id := ""
	if identity != ([2]string{}) {
		id = identity[0] + "\x00" + identity[1]
	}
	return buildServiceSpec(serviceGOOS, home, exe, env, port, id)
}

// canonicalPath makes p absolute and resolves symlinks in its nearest
// existing ancestor, re-attaching the parts that do not exist yet, so a
// path names the same service before and after the daemon creates it.
func canonicalPath(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	p = filepath.Clean(p)
	var tail []string
	for dir := p; ; {
		if r, err := filepath.EvalSymlinks(dir); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				r = filepath.Join(r, tail[i])
			}
			return r
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return p
		}
		tail = append(tail, filepath.Base(dir))
		dir = parent
	}
}

// upperKeys normalizes an environment for Windows, where variable names are
// case-insensitive and arrive in whatever case the caller used.
func upperKeys(env map[string]string) map[string]string {
	normalized := make(map[string]string, len(env))
	for k, v := range env {
		normalized[strings.ToUpper(k)] = v
	}
	return normalized
}

// renderLaunchdPlist renders a launchd user agent. KeepAlive restarts the
// daemon only after a crash: `ao stop` exits cleanly and stays stopped.
func renderLaunchdPlist(spec serviceSpec) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	b.WriteString("<!-- " + serviceMarker + " -->\n")
	b.WriteString(`<plist version="1.0">` + "\n<dict>\n")
	fmt.Fprintf(&b, "\t<key>Label</key>\n\t<string>%s</string>\n", xmlEscape(spec.Name))
	b.WriteString("\t<key>ProgramArguments</key>\n\t<array>\n")
	for _, a := range spec.Args {
		fmt.Fprintf(&b, "\t\t<string>%s</string>\n", xmlEscape(a))
	}
	b.WriteString("\t</array>\n")
	if len(spec.Env) > 0 {
		b.WriteString("\t<key>EnvironmentVariables</key>\n\t<dict>\n")
		for _, k := range sortedKeys(spec.Env) {
			fmt.Fprintf(&b, "\t\t<key>%s</key>\n\t\t<string>%s</string>\n", xmlEscape(k), xmlEscape(spec.Env[k]))
		}
		b.WriteString("\t</dict>\n")
	}
	b.WriteString("\t<key>RunAtLoad</key>\n\t<true/>\n")
	b.WriteString("\t<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>\n")
	b.WriteString("\t<key>ThrottleInterval</key>\n\t<integer>10</integer>\n")
	// Like KillMode=process below: stopping the service must not kill session
	// processes the next daemon adopts.
	b.WriteString("\t<key>AbandonProcessGroup</key>\n\t<true/>\n")
	b.WriteString("</dict>\n</plist>\n")
	return b.String()
}

// renderSystemdUnit renders a systemd --user unit. Restart=on-failure keeps a
// clean `ao stop` stopped.
func renderSystemdUnit(spec serviceSpec) string {
	var b strings.Builder
	b.WriteString("# " + serviceMarker + "\n")
	b.WriteString("[Unit]\nDescription=Orchestrator daemon (ao serve)\n\n[Service]\nType=simple\n")
	quoted := make([]string, len(spec.Args))
	for i, a := range spec.Args {
		quoted[i] = systemdQuote(strings.ReplaceAll(a, "$", "$$"))
	}
	fmt.Fprintf(&b, "ExecStart=%s\n", strings.Join(quoted, " "))
	for _, k := range sortedKeys(spec.Env) {
		fmt.Fprintf(&b, "Environment=%s\n", systemdQuote(k+"="+spec.Env[k]))
	}
	// KillMode=process, as in scripts/setup-self-hosted.sh: a cgroup kill
	// would stop sessions the next daemon must adopt.
	// OOMPolicy=continue: sessions share this cgroup, and the default stops the
	// daemon when one of their processes is OOM-killed.
	b.WriteString("KillMode=process\nOOMPolicy=continue\nRestart=on-failure\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n")
	return b.String()
}

// scheduledTaskDefinition renders the Task Scheduler task install registers:
// it starts the wrapper at logon, and the wrapper lives as long as the daemon.
func scheduledTaskDefinition(spec serviceSpec) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-16"?>` + "\r\n")
	b.WriteString("<!-- " + serviceMarker + " -->\r\n")
	b.WriteString(`<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">` + "\r\n")
	b.WriteString("\t<RegistrationInfo>\r\n\t\t<Description>Orchestrator daemon (ao serve)</Description>\r\n")
	fmt.Fprintf(&b, "\t\t<URI>\\%s</URI>\r\n", xmlEscape(spec.Name))
	b.WriteString("\t</RegistrationInfo>\r\n")
	b.WriteString("\t<Triggers>\r\n\t\t<LogonTrigger>\r\n\t\t\t<Enabled>true</Enabled>\r\n")
	fmt.Fprintf(&b, "\t\t\t<UserId>%s</UserId>\r\n", xmlEscape(currentUserName()))
	b.WriteString("\t\t</LogonTrigger>\r\n\t</Triggers>\r\n")
	b.WriteString("\t<Principals>\r\n\t\t<Principal id=\"Author\">\r\n")
	fmt.Fprintf(&b, "\t\t\t<UserId>%s</UserId>\r\n", xmlEscape(currentUserName()))
	b.WriteString("\t\t\t<LogonType>InteractiveToken</LogonType>\r\n\t\t\t<RunLevel>LeastPrivilege</RunLevel>\r\n\t\t</Principal>\r\n\t</Principals>\r\n")
	b.WriteString("\t<Settings>\r\n")
	b.WriteString("\t\t<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n")
	b.WriteString("\t\t<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n")
	b.WriteString("\t\t<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n")
	b.WriteString("\t\t<AllowHardTerminate>true</AllowHardTerminate>\r\n")
	b.WriteString("\t\t<StartWhenAvailable>true</StartWhenAvailable>\r\n")
	b.WriteString("\t\t<AllowStartOnDemand>true</AllowStartOnDemand>\r\n")
	b.WriteString("\t\t<Enabled>true</Enabled>\r\n\t\t<Hidden>true</Hidden>\r\n")
	b.WriteString("\t\t<RunOnlyIfIdle>false</RunOnlyIfIdle>\r\n\t\t<WakeToRun>false</WakeToRun>\r\n")
	// No time limit, so Task Scheduler never stops a daemon that is serving.
	b.WriteString("\t\t<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n")
	b.WriteString("\t\t<Priority>7</Priority>\r\n")
	// A crash restarts, as with launchd's KeepAlive and systemd's Restart=on-failure.
	b.WriteString("\t\t<RestartOnFailure>\r\n\t\t\t<Interval>PT1M</Interval>\r\n\t\t\t<Count>3</Count>\r\n\t\t</RestartOnFailure>\r\n")
	b.WriteString("\t</Settings>\r\n")
	b.WriteString("\t<Actions Context=\"Author\">\r\n\t\t<Exec>\r\n\t\t\t<Command>cmd.exe</Command>\r\n")
	fmt.Fprintf(&b, "\t\t\t<Arguments>/c \"\"%s\"\"</Arguments>\r\n", xmlEscape(scheduledTaskWrapper(spec)))
	b.WriteString("\t\t</Exec>\r\n\t</Actions>\r\n</Task>\r\n")
	return b.String()
}

func scheduledTaskWrapper(spec serviceSpec) string {
	return strings.TrimSuffix(spec.File, ".xml") + ".cmd"
}

func scheduledTaskPIDFile(spec serviceSpec) string {
	return strings.TrimSuffix(spec.File, ".xml") + ".pid"
}

// scheduledTaskWrapperScript sets the environment Task Scheduler cannot carry
// and records the daemon's PID, which is what status and install wait on.
func scheduledTaskWrapperScript(spec serviceSpec) string {
	var b strings.Builder
	b.WriteString("@echo off\r\n")
	// The values below are UTF-8; cmd reads a batch file in the console code page.
	b.WriteString("chcp 65001 >nul\r\n")
	b.WriteString("rem " + serviceMarker + "\r\n")
	for _, k := range sortedKeys(spec.Env) {
		fmt.Fprintf(&b, "set \"%s=%s\"\r\n", k, strings.ReplaceAll(spec.Env[k], "%", "%%"))
	}
	args := make([]string, 0, len(spec.Args)-1)
	for _, a := range spec.Args[1:] {
		args = append(args, "'"+strings.ReplaceAll(a, "'", "''")+"'")
	}
	fmt.Fprintf(&b, "%%SystemRoot%%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"$p = Start-Process -FilePath '%s' -ArgumentList %s -NoNewWindow -PassThru; Set-Content -LiteralPath '%s' -Value $p.Id -Encoding ASCII; $p.WaitForExit(); exit $p.ExitCode\"\r\n",
		batchLiteral(spec.Args[0]),
		strings.Join(args, ","),
		batchLiteral(scheduledTaskPIDFile(spec)))
	return b.String()
}

// batchLiteral keeps a path from being expanded or ending its own quotes in
// the generated .cmd: cmd expands %NAME% even inside quotes.
func batchLiteral(path string) string {
	return strings.ReplaceAll(strings.ReplaceAll(path, "%", "%%"), "'", "''")
}

// utf16LE encodes the definition the way schtasks /create /xml requires it:
// UTF-16LE with a byte-order mark.
func utf16LE(s string) []byte {
	units := utf16.Encode([]rune(s))
	out := make([]byte, 0, 2*len(units)+2)
	out = append(out, 0xFF, 0xFE)
	for _, u := range units {
		out = binary.LittleEndian.AppendUint16(out, u)
	}
	return out
}

func (c *commandContext) registerScheduledTask(ctx context.Context, spec serviceSpec, definition string) error {
	temporary := strings.TrimSuffix(spec.File, ".xml") + ".task.xml"
	if err := writeFileAtomic(temporary, utf16LE(definition)); err != nil {
		return err
	}
	defer func() { _ = os.Remove(temporary) }()
	return c.serviceCmd(ctx, "schtasks", "/create", "/tn", spec.Name, "/xml", temporary, "/f")
}

func removeScheduledTaskFiles(spec serviceSpec) {
	for _, path := range []string{scheduledTaskWrapper(spec), scheduledTaskPIDFile(spec)} {
		_ = os.Remove(path)
	}
}

func systemdQuote(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "%", "%%")
	// A raw line break would end the directive; systemd decodes C escapes in
	// quoted values.
	s = strings.ReplaceAll(s, "\n", `\n`)
	s = strings.ReplaceAll(s, "\r", `\r`)
	return `"` + s + `"`
}

func xmlEscape(s string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// ownedServiceFile reports whether path exists and was written by install.
func ownedServiceFile(path string) (exists, owned bool, err error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		// A symlink whose target is missing (say, an unmounted dotfiles
		// dir) is still someone else's entry, not a free path.
		if _, lerr := os.Lstat(path); lerr == nil {
			return true, false, nil
		}
		return false, false, nil
	}
	if err != nil {
		return false, false, err
	}
	return true, bytes.Contains(data, []byte(serviceMarker)), nil
}

func (c *commandContext) serviceCmd(ctx context.Context, name string, args ...string) error {
	out, err := c.deps.CommandOutput(ctx, name, args...)
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, msg)
		}
		return fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}

func launchdDomain() string { return "gui/" + strconv.Itoa(os.Getuid()) }

// scheduledTaskRegistered reports whether a task named spec.Name is
// registered, and whether its definition is the one install wrote.
func (c *commandContext) scheduledTaskRegistered(ctx context.Context, spec serviceSpec) (registered, ours bool, err error) {
	out, err := c.deps.CommandOutput(ctx, "schtasks", "/query", "/tn", spec.Name, "/xml")
	if err != nil {
		if scheduledTaskUnknown(err) {
			return false, false, nil
		}
		return false, false, fmt.Errorf("schtasks /query /tn %s: %w", spec.Name, err)
	}
	return true, strings.Contains(scheduledTaskText(out), serviceMarker), nil
}

// scheduledTaskUnknown reports the exit status schtasks uses for a task it
// does not know, as launchdJobLoaded reads launchd's.
func scheduledTaskUnknown(err error) bool {
	var exitErr *exec.ExitError
	return (errors.As(err, &exitErr) && exitErr.ExitCode() == 1) || strings.Contains(err.Error(), "exit status 1")
}

// scheduledTaskText decodes schtasks output, which is UTF-16LE on some Windows
// versions and the console code page on others.
func scheduledTaskText(out []byte) string {
	if len(out) < 2 || out[0] != 0xFF || out[1] != 0xFE {
		return string(out)
	}
	units := make([]uint16, 0, (len(out)-2)/2)
	for i := 2; i+1 < len(out); i += 2 {
		units = append(units, binary.LittleEndian.Uint16(out[i:]))
	}
	return string(utf16.Decode(units))
}

// scheduledTaskState asks Task Scheduler whether the task runs, and whether it
// is enabled. schtasks /query /fo list localizes its field names, so the answer
// comes from the Task Scheduler module, whose StateEnum names are English on
// every locale. It falls back to schtasks when PowerShell does not answer.
func (c *commandContext) scheduledTaskState(ctx context.Context, spec serviceSpec) (running, enabled bool, err error) {
	script := fmt.Sprintf("(Get-ScheduledTask -TaskName '%s').State", strings.ReplaceAll(spec.Name, "'", "''"))
	if out, err := c.deps.CommandOutput(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", script); err == nil {
		switch strings.TrimSpace(scheduledTaskText(out)) {
		case "Running", "Queued":
			return true, true, nil
		case "Ready":
			return false, true, nil
		case "Disabled":
			return false, false, nil
		}
	}
	return c.scheduledTaskStateFromList(ctx, spec)
}

// scheduledTaskStateFromList reads the status from schtasks output, which only
// answers on an English Windows.
func (c *commandContext) scheduledTaskStateFromList(ctx context.Context, spec serviceSpec) (running, enabled bool, err error) {
	out, _ := c.deps.CommandOutput(ctx, "schtasks", "/query", "/tn", spec.Name, "/fo", "list")
	text := scheduledTaskText(out)
	for _, line := range strings.Split(text, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(k) != "Status" {
			continue
		}
		switch strings.TrimSpace(v) {
		case "Running", "Queued":
			return true, true, nil
		case "Ready", "Disabled":
			return false, strings.TrimSpace(v) == "Ready", nil
		}
	}
	return false, false, fmt.Errorf("schtasks /query /tn %s: unrecognized status output %q", spec.Name, strings.TrimSpace(text))
}

func (c *commandContext) serviceLoaded(ctx context.Context, spec serviceSpec) bool {
	switch spec.Manager {
	case serviceManagerLaunchd:
		return c.serviceCmd(ctx, "launchctl", "print", launchdDomain()+"/"+spec.Name) == nil
	case serviceManagerSystemd:
		return c.serviceCmd(ctx, "systemctl", "--user", "is-active", "--quiet", spec.Name+".service") == nil
	case serviceManagerScheduler:
		registered, _, err := c.scheduledTaskRegistered(ctx, spec)
		return err == nil && registered
	}
	return false
}

func (c *commandContext) serviceInstall(ctx context.Context, opts serviceOptions) (serviceStatus, error) {
	spec, err := c.currentServiceSpec(opts.port)
	if err != nil {
		return serviceStatus{}, err
	}
	unlock, err := lockServiceChanges(ctx)
	if err != nil {
		return serviceStatus{}, err
	}
	defer unlock()
	if spec.Manager == serviceManagerSystemd && strings.Contains(spec.Args[0], "$") {
		// systemd expands $ in ExecStart, and its ":" prefix that turns
		// expansion off needs systemd 249+. status and uninstall still work.
		return serviceStatus{}, fmt.Errorf("the ao binary path %q contains a $, which a systemd unit cannot run reliably; install ao in a path without one", spec.Args[0])
	}
	if err := refuseSelfHostedConflict(spec); err != nil {
		return serviceStatus{}, err
	}
	exists, owned, err := ownedServiceFile(spec.File)
	if err != nil {
		return serviceStatus{}, err
	}
	if exists && !owned {
		return serviceStatus{}, fmt.Errorf("%s exists and was not written by `ao service install`; leaving it alone", spec.File)
	}
	if !exists && spec.Manager == serviceManagerLaunchd {
		// The label is loaded but not from our file: another definition owns
		// it, and booting it out could stop something that isn't ours.
		if loaded, err := c.launchdJobLoaded(ctx, spec); err != nil {
			return serviceStatus{}, err
		} else if loaded {
			return serviceStatus{}, fmt.Errorf("a launchd job named %s is already loaded, but not from %s; leaving it alone. If it is a leftover of ours, remove it with: launchctl bootout %s/%s", spec.Name, spec.File, launchdDomain(), spec.Name)
		}
	}
	if exists && spec.Manager == serviceManagerLaunchd {
		if _, err := c.ownLaunchdJobLoaded(ctx, spec); err != nil {
			return serviceStatus{}, err
		}
	}
	if spec.Manager == serviceManagerScheduler {
		registered, ours, err := c.scheduledTaskRegistered(ctx, spec)
		if err != nil {
			return serviceStatus{}, err
		}
		if registered && !ours {
			return serviceStatus{}, fmt.Errorf("a scheduled task named %s is already registered, but not from %s; leaving it alone. Remove it with: schtasks /delete /tn \"%s\" /f", spec.Name, spec.File, spec.Name)
		}
	}
	if spec.Manager == serviceManagerSystemd {
		// systemd may already resolve this name to a unit elsewhere (such as
		// /etc/systemd/user); writing ours would take it over on restart.
		// Our own file existing proves nothing either: the user manager may
		// not read the XDG_CONFIG_HOME this shell has, so a reinstall would
		// restart a unit that is not ours.
		frag, err := c.systemdUnitFragment(ctx, spec)
		if err != nil {
			// Unknown is not "free": a local unit would take over the name.
			return serviceStatus{}, fmt.Errorf("check for an existing %s.service: %w", spec.Name, err)
		}
		if frag != "" && canonicalPath(frag) != canonicalPath(spec.File) {
			return serviceStatus{}, fmt.Errorf("a systemd user unit named %s.service already exists at %s (the user manager does not load %s); leaving it alone", spec.Name, frag, spec.File)
		}
	}
	before, err := c.inspectDaemon(ctx)
	if err != nil {
		return serviceStatus{}, err
	}
	if before.State == stateReady || before.State == stateNotReady {
		// The run file may name a daemon for another data dir, as when only
		// AO_DATA_DIR changed: the service's serve would refuse it.
		_, dataDir, _, err := config.ResolvePaths()
		if err != nil {
			return serviceStatus{}, err
		}
		if err := checkDaemonDataDir(before, dataDir); err != nil {
			return serviceStatus{}, err
		}
	}
	// The daemon a previous install of this service runs is not "existing":
	// the reinstall replaces it.
	oldJobPID := c.servicePID(ctx, spec)
	content := renderLaunchdPlist(spec)
	switch spec.Manager {
	case serviceManagerSystemd:
		content = renderSystemdUnit(spec)
	case serviceManagerScheduler:
		content = scheduledTaskDefinition(spec)
	}
	// A reinstall replaces our earlier definition; keep it, and whether that
	// service was running, so a failed reinstall can put it back.
	var previous []byte
	var previousWrapper []byte
	previousRunning, previousEnabled := false, false
	if exists {
		if previous, err = os.ReadFile(spec.File); err != nil {
			return serviceStatus{}, err
		}
		if spec.Manager == serviceManagerScheduler {
			if previousWrapper, err = os.ReadFile(scheduledTaskWrapper(spec)); err != nil {
				return serviceStatus{}, err
			}
		}
		// A failed query is not a state to restore: stop before replacing
		// anything when the earlier service's state is unknown.
		if previousRunning, previousEnabled, err = c.serviceState(ctx, spec); err != nil {
			return serviceStatus{}, fmt.Errorf("cannot tell the state of the installed %s, so it was left as it is: %w", spec.Name, err)
		}
	}
	if err := os.MkdirAll(filepath.Dir(spec.File), 0o700); err != nil {
		return serviceStatus{}, err
	}
	if err := writeFileAtomic(spec.File, []byte(content)); err != nil {
		return serviceStatus{}, err
	}
	// Leave nothing behind when the service manager refuses the file; after
	// a failed reinstall, restore the earlier definition and its state.
	enabled, restarted := false, false
	rollback := func(cause error) (serviceStatus, error) {
		// An interrupt may have cancelled ctx; the compensating steps must
		// still run.
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), launchdServiceGoneWait)
		defer cancel()
		if exists && spec.Manager == serviceManagerSystemd && !enabled && !restarted {
			// Nothing was enabled or restarted by name yet, so the unit's state
			// is untouched: put the earlier file back and reload, without any
			// command that acts on whatever unit the manager loads under that
			// name (after a conflict it is not ours).
			if err := writeFileAtomic(spec.File, previous); err != nil {
				return serviceStatus{}, fmt.Errorf("%w; restoring the previous service also failed: %w", cause, err)
			}
			if err := c.serviceCmd(rctx, "systemctl", "--user", "daemon-reload"); err != nil {
				return serviceStatus{}, fmt.Errorf("%w; restoring the previous service also failed: %w", cause, err)
			}
			return serviceStatus{}, cause
		}
		if exists {
			if err := c.restorePreviousService(rctx, spec, previous, previousWrapper, previousRunning, previousEnabled, restarted); err != nil {
				return serviceStatus{}, fmt.Errorf("%w; restoring the previous service also failed: %w", cause, err)
			}
			return serviceStatus{}, cause
		}
		if restarted {
			// A start job systemd accepted can outlive a cancelled client:
			// stop the unit before its definition goes, or keep the file.
			if spec.Manager == serviceManagerScheduler {
				_ = c.serviceCmd(rctx, "schtasks", "/end", "/tn", spec.Name)
				if err := c.serviceCmd(rctx, "schtasks", "/delete", "/tn", spec.Name, "/f"); err != nil {
					return serviceStatus{}, fmt.Errorf("%w; rollback also failed, so %s was kept for `ao service uninstall`: %w", cause, spec.File, err)
				}
			} else if err := c.serviceCmd(rctx, "systemctl", "--user", "stop", spec.Name+".service"); err != nil {
				return serviceStatus{}, fmt.Errorf("%w; rollback could not stop the unit, so %s was kept for `ao service uninstall`: %w", cause, spec.File, err)
			}
		}
		if enabled {
			// Keep the unit when its enablement links cannot be removed, so
			// `ao service uninstall` can still clean them up.
			if err := c.serviceCmd(rctx, "systemctl", "--user", "disable", spec.Name+".service"); err != nil {
				return serviceStatus{}, fmt.Errorf("%w; rollback also failed, so %s was kept for `ao service uninstall`: %w", cause, spec.File, err)
			}
		}
		// Remove only the file this attempt wrote: a concurrent install may
		// have replaced it meanwhile.
		if current, err := os.ReadFile(spec.File); err == nil && string(current) == content {
			_ = os.Remove(spec.File)
			if spec.Manager == serviceManagerScheduler {
				removeScheduledTaskFiles(spec)
			}
		}
		return serviceStatus{}, cause
	}
	switch spec.Manager {
	case serviceManagerLaunchd:
		if exists {
			// Reload our earlier install so a changed binary, port or env
			// takes effect.
			_ = c.serviceCmd(ctx, "launchctl", "bootout", launchdDomain()+"/"+spec.Name)
		}
		if err := c.launchdBootstrap(ctx, spec); err != nil {
			return rollback(err)
		}
	case serviceManagerSystemd:
		if err := c.serviceCmd(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
			return rollback(fmt.Errorf("%w (is a systemd user session running?)", err))
		}
		// Ask the manager whether it found our file after the reload. If not
		// (its unit search path differs from this shell's XDG_CONFIG_HOME),
		// enable it by path so systemd links it in, then reload so restart
		// finds it. A unit loaded from elsewhere is not ours to enable.
		frag, err := c.systemdUnitFragment(ctx, spec)
		if err != nil {
			return rollback(err)
		}
		if frag != "" && canonicalPath(frag) != canonicalPath(spec.File) {
			return rollback(fmt.Errorf("a systemd user unit named %s.service already exists at %s (the user manager does not load %s)", spec.Name, frag, spec.File))
		}
		byPath := frag == ""
		unit := spec.Name + ".service"
		if byPath {
			unit = spec.File
		}
		// enable can create its link and then fail (on systemd 255, in its
		// implicit reload): treat it as possibly done before calling it, so
		// a rollback always removes the link. Set only here, after the
		// identity checks, so a conflict's rollback never disables a unit
		// that is not ours. The reload above covers --no-reload.
		enabled = true
		if err := c.serviceCmd(ctx, "systemctl", "--user", "enable", "--no-reload", unit); err != nil {
			return rollback(err)
		}
		if byPath {
			if err := c.serviceCmd(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
				return rollback(err)
			}
		}
		restarted = true // a job systemd accepted may run even if the client fails
		if err := c.serviceCmd(ctx, "systemctl", "--user", "restart", spec.Name+".service"); err != nil {
			return rollback(err)
		}
	case serviceManagerScheduler:
		if exists {
			// Replacing a registered task: stop the running one first, so the
			// new definition takes effect now.
			_ = c.serviceCmd(ctx, "schtasks", "/end", "/tn", spec.Name)
		}
		if err := writeFileAtomic(scheduledTaskWrapper(spec), []byte(scheduledTaskWrapperScript(spec))); err != nil {
			return rollback(err)
		}
		if err := c.registerScheduledTask(ctx, spec, content); err != nil {
			return rollback(err)
		}
		restarted = true // a task schtasks accepted may run even if the client fails
		if err := c.serviceCmd(ctx, "schtasks", "/run", "/tn", spec.Name); err != nil {
			return rollback(err)
		}
	}
	st := serviceStatus{Manager: spec.Manager, Name: spec.Name, File: spec.File, Installed: true, Loaded: true, ExistingDaemon: before.State == stateReady && before.PID != oldJobPID}
	c.fillLinger(ctx, spec, &st)
	if opts.noWait {
		return st, nil
	}
	cfg, err := config.Load()
	if err != nil {
		return serviceStatus{}, err
	}
	servePID, err := c.waitServiceAttached(ctx, spec, cfg, opts.timeout)
	if err != nil {
		return serviceStatus{}, fmt.Errorf("service installed, but %w", err)
	}
	if _, err := c.waitServeReady(ctx, cfg, 0, nil, opts.timeout, false, nil); err != nil {
		return serviceStatus{}, fmt.Errorf("service installed, but %w", err)
	}
	// Ready must mean supervised: the attached serve is still running after
	// the readiness wait, and still after the final daemon observation, so
	// both the reported daemon state and supervision are the latest.
	supervised := func() error {
		if _, err := os.Stat(serveAttachMarker(canonicalPath(cfg.RunFilePath), servePID)); err != nil || c.servicePID(ctx, spec) != servePID {
			return fmt.Errorf("service installed, but its ao serve (pid %d) exited after starting; check it with `ao service status`", servePID)
		}
		return nil
	}
	if err := supervised(); err != nil {
		return serviceStatus{}, err
	}
	ds, err := c.inspectDaemon(ctx)
	if err != nil {
		return serviceStatus{}, err
	}
	st.Daemon = &ds
	if ds.State != stateReady || checkDaemonDataDir(ds, cfg.DataDir) != nil {
		return st, fmt.Errorf("service installed, but the daemon is %s now; check it with `ao service status`", ds.State)
	}
	if err := supervised(); err != nil {
		return serviceStatus{}, err
	}
	return st, nil
}

// serviceLockWait is how long install or uninstall waits for another one
// working on the same data dir's service to finish.
var serviceLockWait = 30 * time.Second

// lockServiceChanges serializes install and uninstall for this data dir's
// service, from the ownership checks through activation or rollback, so one
// cannot stop or remove a unit another has just installed. The lock file
// lives in the data dir; a filesystem without file locks runs unguarded.
func lockServiceChanges(ctx context.Context) (func(), error) {
	_, dataDir, _, err := config.ResolvePaths()
	if err != nil {
		return nil, err
	}
	lock, err := datadirlock.AcquireNamed(ctx, dataDir, "service.lock", serviceLockWait)
	switch {
	case errors.Is(err, datadirlock.ErrUnsupported):
		return func() {}, nil
	case errors.Is(err, datadirlock.ErrLocked):
		return nil, fmt.Errorf("another `ao service install` or `ao service uninstall` is running for %s; try again when it finishes", dataDir)
	case err != nil:
		return nil, err
	}
	return func() { _ = lock.Release() }, nil
}

// systemdUnitFragment returns the file the systemd user manager loads for
// spec's unit name, or "" when the manager knows no such unit.
func (c *commandContext) systemdUnitFragment(ctx context.Context, spec serviceSpec) (string, error) {
	out, err := c.deps.CommandOutput(ctx, "systemctl", "--user", "show", "-p", "FragmentPath", "--value", spec.Name+".service")
	if err != nil {
		return "", fmt.Errorf("systemctl --user show: %w: %s (is a systemd user session running?)", err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

// systemdReinstallReason asks for the policy in effect: a drop-in may set it, and systemd before 243 has none.
func (c *commandContext) systemdReinstallReason(ctx context.Context, spec serviceSpec) (string, error) {
	data, err := os.ReadFile(spec.File)
	if err != nil {
		return "", err
	}
	if bytes.Contains(data, []byte("\nOOMPolicy=")) {
		return "", nil
	}
	out, err := c.deps.CommandOutput(ctx, "systemctl", "--user", "show", "-p", "OOMPolicy", "--value", spec.Name+".service")
	if err != nil || strings.TrimSpace(string(out)) != "stop" {
		return "", nil
	}
	return "an older version wrote this service, so systemd stops the daemon when any one agent process runs out of memory; run `ao service install` again with the options you installed it with (this restarts the daemon)", nil
}

// waitServiceAttached waits until the service's serve has started running or
// watching a daemon, so a command run right after install (such as `ao stop`)
// reaches it and is not mistaken for a missing daemon.
func (c *commandContext) waitServiceAttached(ctx context.Context, spec serviceSpec, cfg config.Config, timeout time.Duration) (int, error) {
	deadline := c.deps.Now().Add(timeout)
	for {
		if pid := c.servicePID(ctx, spec); pid > 0 {
			if _, err := os.Stat(serveAttachMarker(canonicalPath(cfg.RunFilePath), pid)); err == nil {
				return pid, nil
			}
		}
		if !c.deps.Now().Before(deadline) {
			return 0, fmt.Errorf("the service did not start within %s; check it with `ao service status`", timeout)
		}
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		c.deps.Sleep(250 * time.Millisecond)
	}
}

// selfHostedServiceNames are the user services scripts/setup-self-hosted.sh
// installs for a self-hosted host, by service manager. They supervise
// `ao daemon` themselves and are left as they are.
var selfHostedServiceNames = map[string]string{
	serviceManagerLaunchd: "dev.aoagents.self-hosted.plist",
	serviceManagerSystemd: "ao-self-hosted.service",
}

// selfHostedService returns the self-hosted host service file next to where
// spec would be written, and the data dir its daemon uses, when it exists.
func selfHostedService(spec serviceSpec) (file, dataDir string, err error) {
	name := selfHostedServiceNames[spec.Manager]
	if name == "" {
		return "", "", nil
	}
	home, _ := os.UserHomeDir()
	// Next to our file, and where the setup script itself writes: it ignores
	// XDG_CONFIG_HOME and always uses ~/.config/systemd/user.
	candidates := []string{filepath.Join(filepath.Dir(spec.File), name)}
	if spec.Manager == serviceManagerSystemd && home != "" {
		candidates = append(candidates, filepath.Join(home, ".config", "systemd", "user", name))
	}
	var data []byte
	for _, candidate := range candidates {
		b, err := os.ReadFile(candidate)
		if errors.Is(err, fs.ErrNotExist) {
			continue // confirmed absent: try the next place
		}
		if err != nil {
			// A definition that exists but cannot be read is not "no
			// conflict".
			return "", "", fmt.Errorf("read self-hosted host service %s: %w", candidate, err)
		}
		file, data = candidate, b
		break
	}
	if file == "" {
		return "", "", nil
	}
	dataDir = filepath.Join(home, ".ao", "data")
	// The script's runner exports AO_DATA_DIR only when it was set at setup;
	// the default applies only after reading a runner that sets none.
	if runner := selfHostedRunnerRE.Find(data); runner != nil {
		path := string(runner)
		if spec.Manager == serviceManagerLaunchd {
			path = html.UnescapeString(path) // plistlib writes & as &amp;
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return file, "", fmt.Errorf("read the self-hosted host service's runner %s: %w", path, err)
		}
		if m := selfHostedDataDirRE.FindSubmatch(body); m != nil {
			// Only a CR may follow the word: trimming spaces would drop an
			// escaped trailing space that belongs to the path.
			dataDir = shellUnquote(strings.TrimRight(string(m[1]), "\r"))
		}
	}
	return file, dataDir, nil
}

var (
	selfHostedRunnerRE  = regexp.MustCompile(`/[^"<>\n]*run-daemon\.sh`)
	selfHostedDataDirRE = regexp.MustCompile(`(?m)^export AO_DATA_DIR=(.+)$`)
)

// shellUnquote decodes one word as bash wrote it with printf %q, without
// running anything: backslash escapes, 'single', "double" and $'ANSI-C'
// quoting. Plain words come back unchanged.
func shellUnquote(word string) string {
	var b strings.Builder
	for i := 0; i < len(word); i++ {
		ch := word[i]
		switch {
		case ch == '\\' && i+1 < len(word):
			i++
			b.WriteByte(word[i])
		case ch == '\'':
			end := strings.IndexByte(word[i+1:], '\'')
			if end < 0 {
				b.WriteString(word[i+1:])
				return b.String()
			}
			b.WriteString(word[i+1 : i+1+end])
			i += end + 1
		case ch == '"':
			for i++; i < len(word) && word[i] != '"'; i++ {
				if word[i] == '\\' && i+1 < len(word) && strings.IndexByte("$`\"\\\n", word[i+1]) >= 0 {
					i++
				}
				b.WriteByte(word[i])
			}
		case ch == '$' && i+1 < len(word) && word[i+1] == '\'':
			i = decodeANSIC(word, i+2, &b)
		default:
			b.WriteByte(ch)
		}
	}
	return b.String()
}

// decodeANSIC decodes the body of a $'...' word starting at word[i] into b,
// as bash does: single-letter escapes, octal \nnn, hex \xHH and \uHHHH /
// \UHHHHHHHH. printf %q writes non-ASCII bytes as octal under LC_ALL=C. It
// returns the index of the closing quote.
func decodeANSIC(word string, i int, b *strings.Builder) int {
	simple := map[byte]byte{'a': '\a', 'b': '\b', 'e': 0x1b, 'E': 0x1b, 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t', 'v': '\v', '\\': '\\', '\'': '\'', '"': '"', '?': '?'}
	digits := func(start, limit int, ok func(byte) bool) int {
		end := start
		for end < len(word) && end-start < limit && ok(word[end]) {
			end++
		}
		return end
	}
	isOct := func(c byte) bool { return c >= '0' && c <= '7' }
	isHex := func(c byte) bool { return strings.IndexByte("0123456789abcdefABCDEF", c) >= 0 }
	for ; i < len(word) && word[i] != '\''; i++ {
		if word[i] != '\\' || i+1 >= len(word) {
			b.WriteByte(word[i])
			continue
		}
		i++
		c := word[i]
		if v, ok := simple[c]; ok {
			b.WriteByte(v)
			continue
		}
		switch {
		case isOct(c):
			end := digits(i, 3, isOct)
			var v byte // wraps to one byte, as bash does for \777
			for _, d := range []byte(word[i:end]) {
				v = v*8 + (d - '0')
			}
			b.WriteByte(v)
			i = end - 1
		case c == 'x':
			end := digits(i+1, 2, isHex)
			if end == i+1 {
				b.WriteString(`\x`)
				continue
			}
			var v byte
			for _, d := range []byte(word[i+1 : end]) {
				v = v*16 + hexVal(d)
			}
			b.WriteByte(v)
			i = end - 1
		case c == 'u' || c == 'U':
			n := 4
			if c == 'U' {
				n = 8
			}
			end := digits(i+1, n, isHex)
			if end == i+1 {
				b.WriteByte('\\')
				b.WriteByte(c)
				continue
			}
			var r rune
			for _, d := range []byte(word[i+1 : end]) {
				r = r*16 + rune(hexVal(d))
			}
			b.WriteRune(r) // an out-of-range code point is written as U+FFFD
			i = end - 1
		default:
			b.WriteByte('\\')
			b.WriteByte(c)
		}
	}
	return i
}

func hexVal(c byte) byte {
	switch {
	case c >= 'a':
		return c - 'a' + 10
	case c >= 'A':
		return c - 'A' + 10
	default:
		return c - '0'
	}
}

// shellQuote quotes s for a POSIX shell so it is taken literally ($, spaces,
// quotes and all) when a user pastes the command.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// refuseSelfHostedConflict stops an install that would put a second service
// on the data dir a self-hosted host service already keeps running: the two
// would fight over one daemon, and the script's service restarts it after
// `ao stop`.
func refuseSelfHostedConflict(spec serviceSpec) error {
	file, theirs, err := selfHostedService(spec)
	if err != nil {
		return err
	}
	if file == "" {
		return nil
	}
	_, ours, _, err := config.ResolvePaths()
	if err != nil {
		return err
	}
	if !sameDir(theirs, ours) {
		return nil
	}
	remove := fmt.Sprintf("launchctl bootout %s/dev.aoagents.self-hosted && rm %s", launchdDomain(), shellQuote(file))
	if spec.Manager == serviceManagerSystemd {
		remove = fmt.Sprintf("systemctl --user disable --now ao-self-hosted.service && rm %s", shellQuote(file))
	}
	return fmt.Errorf("this machine already keeps Orchestrator running with the self-hosted host service %s, on the same data dir %s; a second service would fight it. Keep using that service, or remove it first: %s", file, ours, remove)
}

// fillLinger records, for a systemd service, whether the user lingers and the
// command that turns it on. It leaves both unset when loginctl cannot answer.
func (c *commandContext) fillLinger(ctx context.Context, spec serviceSpec, st *serviceStatus) {
	if spec.Manager != serviceManagerSystemd {
		return
	}
	name := currentUserName()
	if name == "" {
		return
	}
	out, err := c.deps.CommandOutput(ctx, "loginctl", "show-user", name, "-p", "Linger", "--value")
	if err != nil {
		return
	}
	linger := strings.TrimSpace(string(out)) == "yes"
	st.Linger = &linger
	if !linger {
		st.LingerFix = "loginctl enable-linger " + name
	}
}

func currentUserName() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return os.Getenv("USER")
}

// servicePID is the PID of the service's running process, or 0.
//
// For a Task Scheduler task it is the PID the wrapper saved, and Windows may
// have reused that number since: callers must confirm the daemon's serve attach
// marker for the PID before acting on it.
func (c *commandContext) servicePID(ctx context.Context, spec serviceSpec) int {
	var out []byte
	var err error
	switch spec.Manager {
	case serviceManagerLaunchd:
		out, err = c.deps.CommandOutput(ctx, "launchctl", "print", launchdDomain()+"/"+spec.Name)
		if err != nil {
			return 0
		}
		for _, line := range strings.Split(string(out), "\n") {
			if k, v, ok := strings.Cut(strings.TrimSpace(line), "="); ok && strings.TrimSpace(k) == "pid" {
				pid, _ := strconv.Atoi(strings.TrimSpace(v))
				return pid
			}
		}
	case serviceManagerSystemd:
		out, err = c.deps.CommandOutput(ctx, "systemctl", "--user", "show", "-p", "MainPID", "--value", spec.Name+".service")
		if err != nil {
			return 0
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(out)))
		return pid
	case serviceManagerScheduler:
		data, err := os.ReadFile(scheduledTaskPIDFile(spec))
		if err != nil {
			return 0
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
		if pid <= 0 || !c.deps.ProcessAlive(pid) {
			return 0
		}
		return pid
	}
	return 0
}

// serviceState reports whether the installed service is running and enabled,
// or an error when the service manager does not give a clear answer.
func (c *commandContext) serviceState(ctx context.Context, spec serviceSpec) (running, enabled bool, err error) {
	switch spec.Manager {
	case serviceManagerLaunchd:
		running, err = c.launchdJobLoaded(ctx, spec)
		return running, true, err
	case serviceManagerSystemd:
		unit := spec.Name + ".service"
		active, _ := c.deps.CommandOutput(ctx, "systemctl", "--user", "is-active", unit)
		switch strings.TrimSpace(string(active)) {
		case "active", "activating", "reloading", "deactivating":
			running = true
		case "inactive", "failed":
		default:
			return false, false, fmt.Errorf("systemctl --user is-active %s: %q", unit, strings.TrimSpace(string(active)))
		}
		state, _ := c.deps.CommandOutput(ctx, "systemctl", "--user", "is-enabled", unit)
		switch strings.TrimSpace(string(state)) {
		case "enabled", "static", "alias", "indirect", "generated", "transient":
			enabled = true
		// Runtime-only enablement is not persistent: a rollback must remove a
		// persistent link a failed install added.
		case "enabled-runtime", "disabled", "linked", "linked-runtime", "masked", "masked-runtime":
		default:
			return false, false, fmt.Errorf("systemctl --user is-enabled %s: %q", unit, strings.TrimSpace(string(state)))
		}
		return running, enabled, nil
	case serviceManagerScheduler:
		registered, _, err := c.scheduledTaskRegistered(ctx, spec)
		if err != nil {
			return false, false, err
		}
		if !registered {
			return false, false, nil
		}
		return c.scheduledTaskState(ctx, spec)
	}
	return false, false, nil
}

// launchdJobLoaded asks launchd whether the job is loaded. It tells a job
// launchd does not know (exit 113, "Could not find service") from a query
// that failed, which it returns as an error.
func (c *commandContext) launchdJobLoaded(ctx context.Context, spec serviceSpec) (bool, error) {
	loaded, _, err := c.launchdJob(ctx, spec)
	return loaded, err
}

// ownLaunchdJobLoaded fails for a job from another file: homes can share a label.
func (c *commandContext) ownLaunchdJobLoaded(ctx context.Context, spec serviceSpec) (bool, error) {
	loaded, path, err := c.launchdJob(ctx, spec)
	if err != nil || !loaded {
		return false, err
	}
	if !filepath.IsAbs(path) {
		return false, fmt.Errorf("launchd does not say which file the loaded job %s comes from, so it may not be %s; leaving both alone", spec.Name, spec.File)
	}
	if canonicalPath(path) != canonicalPath(spec.File) {
		return false, fmt.Errorf("launchd loaded %s from %s, not from %s; leaving both alone. If that job is a leftover, stop it first with: launchctl bootout %s/%s", spec.Name, path, spec.File, launchdDomain(), spec.Name)
	}
	return true, nil
}

func (c *commandContext) launchdJob(ctx context.Context, spec serviceSpec) (loaded bool, path string, err error) {
	out, err := c.deps.CommandOutput(ctx, "launchctl", "print", launchdDomain()+"/"+spec.Name)
	if err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			// Nested blocks are indented by more than one tab.
			if value, ok := strings.CutPrefix(line, "\tpath = "); ok {
				return true, strings.TrimSpace(value), nil
			}
		}
		return true, "", nil
	}
	var exitErr *exec.ExitError
	if (errors.As(err, &exitErr) && exitErr.ExitCode() == 113) || strings.Contains(err.Error(), "exit status 113") || strings.Contains(string(out), "Could not find service") {
		return false, "", nil
	}
	if msg := strings.TrimSpace(string(out)); msg != "" {
		return false, "", fmt.Errorf("launchctl print: %w: %s", err, msg)
	}
	return false, "", fmt.Errorf("launchctl print: %w", err)
}

// launchdJobEnabled returns nil when launchd's answer is missing or unfamiliar.
func (c *commandContext) launchdJobEnabled(ctx context.Context, spec serviceSpec) *bool {
	out, err := c.deps.CommandOutput(ctx, "launchctl", "print-disabled", launchdDomain())
	if err != nil {
		return nil
	}
	_, list, ok := strings.Cut(string(out), "disabled services = {")
	if !ok {
		return nil
	}
	list, _, ok = strings.Cut(list, "}")
	if !ok {
		return nil
	}
	enabled := true // a job without an override is enabled
	for _, line := range strings.Split(list, "\n") {
		label, value, _ := strings.Cut(strings.TrimSpace(line), " => ")
		if label != strconv.Quote(spec.Name) {
			continue
		}
		switch value {
		case "disabled", "true": // older macOS prints whether it is disabled
			enabled = false
		case "enabled", "false":
		default:
			return nil
		}
	}
	return &enabled
}

// restorePreviousService puts back the definition a failed reinstall
// replaced, and starts it again if it was running before.
func (c *commandContext) restorePreviousService(ctx context.Context, spec serviceSpec, previous, previousWrapper []byte, wasRunning, wasEnabled, restarted bool) error {
	if err := writeFileAtomic(spec.File, previous); err != nil {
		return err
	}
	switch spec.Manager {
	case serviceManagerLaunchd:
		if wasRunning {
			return c.launchdBootstrap(ctx, spec)
		}
	case serviceManagerSystemd:
		if err := c.serviceCmd(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
			return err
		}
		if restarted && !wasRunning {
			// The failed install's restart may have started the replacement
			// even though the client failed; the earlier service was off.
			if err := c.serviceCmd(ctx, "systemctl", "--user", "stop", spec.Name+".service"); err != nil {
				return err
			}
		}
		if !wasEnabled {
			// The failed install enabled it; a running unit keeps running.
			if err := c.serviceCmd(ctx, "systemctl", "--user", "disable", spec.Name+".service"); err != nil {
				return err
			}
		}
		if wasRunning {
			return c.serviceCmd(ctx, "systemctl", "--user", "restart", spec.Name+".service")
		}
	case serviceManagerScheduler:
		if err := writeFileAtomic(scheduledTaskWrapper(spec), previousWrapper); err != nil {
			return err
		}
		if err := c.registerScheduledTask(ctx, spec, string(previous)); err != nil {
			return err
		}
		if !wasEnabled {
			// The saved XML carries <Enabled>true</Enabled>; a task the user
			// had disabled stays disabled.
			if err := c.serviceCmd(ctx, "schtasks", "/change", "/tn", spec.Name, "/disable"); err != nil {
				return err
			}
		}
		if wasRunning {
			return c.serviceCmd(ctx, "schtasks", "/run", "/tn", spec.Name)
		}
	}
	return nil
}

// writeFileAtomic replaces path with data through a temporary file in the same
// directory, owner-only like the files install writes, so a failed write never leaves a truncated service definition
// (whose missing ownership marker would then block a retry).
func writeFileAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer func() { _ = os.Remove(name) }() // a no-op once renamed
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, 0o600); err != nil {
		return err
	}
	return os.Rename(name, path)
}

// launchdServiceGoneWait bounds how long install waits for launchd to tear a
// booted-out job down; launchd allows a job 20 s to exit before killing it.
const launchdServiceGoneWait = 30 * time.Second

// launchdBootstrap loads the plist. `launchctl bootout` returns before launchd
// has removed a running job, and bootstrapping the same label meanwhile fails
// with "Bootstrap failed: 5", so it waits for the old job to go first and
// retries a refused bootstrap a few times.
func (c *commandContext) launchdBootstrap(ctx context.Context, spec serviceSpec) error {
	deadline := c.deps.Now().Add(launchdServiceGoneWait)
	for c.serviceLoaded(ctx, spec) && c.deps.Now().Before(deadline) {
		c.deps.Sleep(250 * time.Millisecond)
	}
	var err error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			c.deps.Sleep(time.Second)
		}
		if err = c.serviceCmd(ctx, "launchctl", "bootstrap", launchdDomain(), spec.File); err == nil {
			return nil
		}
	}
	return err
}

func (c *commandContext) serviceStatus(ctx context.Context) (serviceStatus, error) {
	spec, err := c.currentServiceSpec(0)
	if err != nil {
		return serviceStatus{}, err
	}
	exists, owned, err := ownedServiceFile(spec.File)
	if err != nil {
		return serviceStatus{}, err
	}
	st := serviceStatus{Manager: spec.Manager, Name: spec.Name, File: spec.File, Installed: exists && owned}
	if st.Installed && spec.Manager == serviceManagerSystemd {
		// The state is queried by name: first make sure that name is our
		// file, or the flags would describe another unit.
		frag, err := c.systemdUnitFragment(ctx, spec)
		if err != nil {
			return serviceStatus{}, fmt.Errorf("cannot tell which unit %s.service is: %w", spec.Name, err)
		}
		if frag != "" && canonicalPath(frag) != canonicalPath(spec.File) {
			st.ConflictingUnit = frag
		}
	}
	if st.Installed && st.ConflictingUnit == "" {
		if spec.Manager == serviceManagerScheduler {
			// A registered task is installed even between runs, which is what
			// status reports; the task's own state is install's question.
			st.Loaded = c.serviceLoaded(ctx, spec)
		} else {
			// A failed manager query is an error, not a confirmed "not loaded".
			running, enabled, err := c.serviceState(ctx, spec)
			if err != nil {
				return serviceStatus{}, fmt.Errorf("cannot tell whether %s is running: %w", spec.Name, err)
			}
			st.Loaded = running
			if spec.Manager == serviceManagerSystemd {
				st.Enabled = &enabled
				if st.ReinstallReason, err = c.systemdReinstallReason(ctx, spec); err != nil {
					return serviceStatus{}, err
				}
			}
			if spec.Manager == serviceManagerLaunchd {
				st.Enabled = c.launchdJobEnabled(ctx, spec)
			}
		}
	}
	c.fillLinger(ctx, spec, &st)
	file, _, err := selfHostedService(spec)
	if err != nil {
		return serviceStatus{}, err
	}
	st.SelfHostedService = file
	ds, err := c.inspectDaemon(ctx)
	if err != nil {
		return serviceStatus{}, err
	}
	st.Daemon = &ds
	return st, nil
}

func (c *commandContext) serviceUninstall(ctx context.Context) (serviceStatus, error) {
	spec, err := c.currentServiceSpec(0)
	if err != nil {
		return serviceStatus{}, err
	}
	unlock, err := lockServiceChanges(ctx)
	if err != nil {
		return serviceStatus{}, err
	}
	defer unlock()
	exists, owned, err := ownedServiceFile(spec.File)
	if err != nil {
		return serviceStatus{}, err
	}
	st := serviceStatus{Manager: spec.Manager, Name: spec.Name, File: spec.File}
	if !exists {
		return st, nil
	}
	if !owned {
		return serviceStatus{}, fmt.Errorf("%s was not written by `ao service install`; leaving it alone", spec.File)
	}
	switch spec.Manager {
	case serviceManagerScheduler:
		registered, ours, err := c.scheduledTaskRegistered(ctx, spec)
		if err != nil {
			// Keep the files so a retry can still remove the task.
			return serviceStatus{}, fmt.Errorf("check whether %s is registered before removing %s: %w", spec.Name, spec.File, err)
		}
		if registered && !ours {
			return serviceStatus{}, fmt.Errorf("the scheduled task %s was not written by `ao service install`; leaving it and %s alone", spec.Name, spec.File)
		}
		if registered {
			// End the task before deleting it, so the running daemon stops
			// with the definition that started it.
			_ = c.serviceCmd(ctx, "schtasks", "/end", "/tn", spec.Name)
			if err := c.serviceCmd(ctx, "schtasks", "/delete", "/tn", spec.Name, "/f"); err != nil {
				return serviceStatus{}, fmt.Errorf("remove the scheduled task before removing %s: %w", spec.File, err)
			}
		}
	case serviceManagerLaunchd:
		loaded, err := c.ownLaunchdJobLoaded(ctx, spec)
		if err != nil {
			// Keep the plist so a retry can still stop the job.
			return serviceStatus{}, fmt.Errorf("check whether %s is loaded before removing %s: %w", spec.Name, spec.File, err)
		}
		if loaded {
			if err := c.serviceCmd(ctx, "launchctl", "bootout", launchdDomain()+"/"+spec.Name); err != nil {
				return serviceStatus{}, err
			}
			// bootout returns before launchd has removed the job; an install
			// right after would see the label still loaded.
			deadline := c.deps.Now().Add(launchdServiceGoneWait)
			for {
				if err := ctx.Err(); err != nil {
					return serviceStatus{}, fmt.Errorf("%w; %s was kept so uninstall can be retried", err, spec.File)
				}
				still, err := c.launchdJobLoaded(ctx, spec)
				if err == nil && !still {
					break
				}
				if !c.deps.Now().Before(deadline) {
					return serviceStatus{}, fmt.Errorf("launchd still lists %s %s after bootout; %s was kept so uninstall can be retried", spec.Name, launchdServiceGoneWait, spec.File)
				}
				c.deps.Sleep(250 * time.Millisecond)
			}
		}
	case serviceManagerSystemd:
		// The unit is changed by name, so first make sure the manager
		// resolves that name to our file: it may read another
		// XDG_CONFIG_HOME than this shell, and stopping a unit elsewhere
		// would stop something that isn't ours.
		frag, err := c.systemdUnitFragment(ctx, spec)
		if err != nil {
			return serviceStatus{}, fmt.Errorf("check which unit %s.service is before removing %s: %w", spec.Name, spec.File, err)
		}
		if frag != "" && canonicalPath(frag) != canonicalPath(spec.File) {
			return serviceStatus{}, fmt.Errorf("a systemd user unit named %s.service already exists at %s (the user manager does not load %s); leaving both alone", spec.Name, frag, spec.File)
		}
		if frag != "" {
			// disable --now also stops it. Keep the unit when that fails, so
			// a retry can still stop the service.
			if err := c.serviceCmd(ctx, "systemctl", "--user", "disable", "--now", spec.Name+".service"); err != nil {
				return serviceStatus{}, fmt.Errorf("stop the service before removing %s: %w", spec.File, err)
			}
		}
		// frag == "": the manager has no such unit, so only our file is left
		// to remove.
	}
	if err := os.Remove(spec.File); err != nil && !errors.Is(err, os.ErrNotExist) {
		return serviceStatus{}, err
	}
	if spec.Manager == serviceManagerScheduler {
		removeScheduledTaskFiles(spec)
	}
	if spec.Manager == serviceManagerSystemd {
		_ = c.serviceCmd(ctx, "systemctl", "--user", "daemon-reload")
	}
	return st, nil
}

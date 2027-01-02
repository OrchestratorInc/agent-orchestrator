// Package config loads the daemon's runtime configuration. The HTTP daemon is
// a loopback-only sidecar: it binds 127.0.0.1, takes no public traffic, and
// reads everything it needs from the environment with sane defaults so it can
// boot with zero configuration in development.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// EnvComputerUse is set to "1" on a chat session's `ao mcp` server when the
// user had "Let agents use this computer" on as the session started; the
// server then offers the computer-use tools. The session manager sets it and
// the CLI reads it.
const EnvComputerUse = "AO_COMPUTER_USE"

// EnvBrowserScripts is set to "0" on a chat session's `ao mcp` server when
// browser scripts are off, so browser_run is not offered.
const EnvBrowserScripts = "AO_BROWSER_SCRIPTS"

// EnvBackgroundCI is set to "1" on a chat session's `ao mcp` server when
// Background CI was on as the session started; the server then offers pr_watch.
const EnvBackgroundCI = "AO_BACKGROUND_CI"

// EnvQuickReplies is set to "1" on an Orchestrator V2 orchestrator's `ao mcp`
// server, which then offers suggest_replies.
const EnvQuickReplies = "AO_QUICK_REPLIES"

// EnvConnectorToken carries a session's connector token to an agent CLI and to the ao-mcp it starts.
const EnvConnectorToken = "AO_CONNECTOR_TOKEN" // #nosec G101 -- the name of an environment variable, not a credential.

// EnvComputerUseTarget is set beside EnvComputerUse to where the session was
// told computer use runs: "local" or the remote host ID chosen under "Run
// computer use on". `ao mcp` sends it with each call, so a session whose
// target changed is refused instead of acting on another computer.
const EnvComputerUseTarget = "AO_COMPUTER_USE_TARGET"

// EnvTerminateOnPRMerge sets the daemon-wide default for whether sessions
// auto-terminate when their PR is merged.
const EnvTerminateOnPRMerge = "AO_TERMINATE_ON_PR_MERGE"

const (
	// LoopbackHost is the only host the daemon ever binds. There is deliberately
	// no AO_HOST env var: the daemon has no auth/CORS/TLS and a stray
	// AO_HOST=0.0.0.0 would turn it into a public no-auth service. If a
	// non-default loopback (e.g. ::1, 127.0.0.2) is ever needed, add it back with
	// an IsLoopback() validator — not a raw env read.
	LoopbackHost = "127.0.0.1"
	// DefaultPort is the single port for REST, terminal mux, health, and control.
	DefaultPort = 3001
	// DefaultRequestTimeout bounds a single REST request. Long-lived terminal mux
	// connections are mounted outside this timeout.
	DefaultRequestTimeout = 60 * time.Second
	// DefaultShutdownTimeout is the hard cap on graceful shutdown. After this
	// the process exits even if connections are still draining.
	DefaultShutdownTimeout = 10 * time.Second
	// DefaultHarnessUpdateInterval is how often the daemon re-checks installed
	// harnesses for updates after its startup check. A full pass probes each
	// harness CLI, so it runs a few times a day rather than continuously.
	DefaultHarnessUpdateInterval = 6 * time.Hour
	// DefaultVersionRefreshIdle is how long an open session must be quiet before
	// it moves to a newly installed harness release. Provider prompt caches
	// expire well within it, so the move costs no cached context.
	DefaultVersionRefreshIdle = 10 * time.Minute
	// MinHarnessUpdateInterval is the shortest AO_HARNESS_UPDATE_INTERVAL accepted.
	MinHarnessUpdateInterval = time.Hour
	// DefaultAgent is the compatibility value used when AO_AGENT is unset. The
	// daemon validates it at startup, but worker/orchestrator spawns resolve from
	// explicit requests or project role config instead of falling back to it.
	DefaultAgent = "claude-code"
	// DefaultTelemetryPostHogHost is the default PostHog ingestion host when
	// remote telemetry is enabled and AO_TELEMETRY_POSTHOG_HOST is unset.
	DefaultTelemetryPostHogHost = "https://us.i.posthog.com"

	// defaultCloudControlPlaneURL is the control plane a build talks to when no
	// override is set. Production, now that the hosted offering is live;
	// AO_CLOUD_CONTROL_PLANE_URL still overrides it (e.g. staging-api for dev).
	defaultCloudControlPlaneURL = "https://api.aoagents.dev"
)

// TelemetryRemote selects the remote telemetry exporter.
type TelemetryRemote string

const (
	// TelemetryRemoteOff disables remote telemetry export.
	TelemetryRemoteOff TelemetryRemote = "off"
	// TelemetryRemotePostHog exports allowlisted events to PostHog.
	TelemetryRemotePostHog TelemetryRemote = "posthog"
)

// TelemetryConfig controls local and remote telemetry behavior.
type TelemetryConfig struct {
	Events bool
	// EventsExplicit distinguishes an operator/supervisor choice from the
	// default. A missing policy file may use a boot-scoped headless token only
	// when AO_TELEMETRY_EVENTS was explicitly set to on.
	EventsExplicit bool
	Metrics        bool
	// Export environment facts are captured before telemetry env is scrubbed.
	IsCI        bool
	IsContainer bool
	Remote      TelemetryRemote
	PostHogKey  string
	PostHogHost string
	// DisabledEvents names event streams that must never reach the remote
	// (billed) sink. This is the kill switch: a stream that turns out to be
	// noisy or expensive can be silenced by configuration, without waiting for
	// users to install a new build. Local storage still records everything.
	DisabledEvents []string
	// AppVersion is the desktop app version the daemon was launched by, stamped
	// on remote events so failures can be attributed to a release. The
	// supervisor passes it in; the daemon applies its binary version if absent.
	AppVersion string
	// SentryDSN, when set (AO_SENTRY_DSN), enables daemon-side Sentry capture of
	// genuine server faults (5xx and panics) with their Go stack. Blank keeps
	// Sentry a no-op. Kept separate from the PostHog key: the two are different
	// processors with different projects.
	SentryDSN string
	// LocalRetention controls how long local telemetry events are kept before
	// pruning. Zero means use the default (30 days).
	LocalRetention time.Duration
}

// GitLabConfig carries the self-managed GitLab host allowlist and per-host
// token overrides. It is loaded once at daemon boot from environment variables
// (no hot-reload), matching the existing config pattern. gitlab.com is always
// allowed (hardcoded in the provider) and does not need to appear here.
type GitLabConfig struct {
	// AllowedHosts is the list of self-managed GitLab hosts (each may include a
	// port, e.g. "gitlab.internal:8443"). gitlab.com is always allowed and is not
	// included here.
	AllowedHosts []string
	// HostTokens maps a self-managed host to a token override. Hosts in
	// AllowedHosts without an explicit entry fall back to the default token
	// (AO_GITLAB_TOKEN / GITLAB_TOKEN / glab).
	HostTokens map[string]string
}

// DefaultAllowedOrigins are the browser origins the daemon's CORS boundary
// trusts. Workspace previews and unrelated local servers are not trusted
// API clients. Native callers remain unauthenticated; paired mobile callers
// use the separately authenticated listener. Every default
// entry must be an origin ordinary web content cannot present:
// app://renderer is the packaged Electron renderer, served from a custom
// scheme only the desktop app registers — no website can bear it. The opaque
// "null" origin (file:// pages, sandboxed iframes on any website) must never
// be added.
var DefaultAllowedOrigins = []string{
	"app://renderer",
}

// Config is the fully-resolved daemon configuration. It is immutable once
// built by Load.
type Config struct {
	// Host is the bind address. Always loopback — see LoopbackHost.
	Host string
	// Port is the TCP port to bind. The daemon fails fast if it is taken.
	Port int
	// RequestTimeout bounds REST request handling.
	RequestTimeout time.Duration
	// ShutdownTimeout is the hard graceful-shutdown deadline.
	ShutdownTimeout          time.Duration
	InstallerShutdownTimeout time.Duration
	// RunFilePath is where the PID + port handshake file (running.json) is
	// written so the Electron supervisor can discover and reap the daemon.
	RunFilePath string
	// DataDir is the directory holding durable SQLite state: DB and WAL files.
	// It is created on first use by the storage layer.
	DataDir string
	// StateDir is the root for non-SQLite AO state. It defaults to ~/.ao. When
	// AO_DATA_DIR is explicitly set, that override is also the state root so an
	// isolated daemon never leaks account state into the default home.
	StateDir string
	// AllowNewerSchema lets the daemon and `ao import` open a database that a
	// newer AO already migrated (AO_ALLOW_NEWER_SCHEMA). It is off by default:
	// both refuse such a database rather than run against a schema they do not
	// know. It exists for developers who switch branches on a shared dev data dir.
	AllowNewerSchema bool
	// Agent is the compatibility agent adapter id selected by AO_AGENT;
	// startSession fails fast if no adapter with this id is registered.
	Agent string
	// AppRunID identifies one desktop-app launch and scopes transient command
	// terminals to it. User shells survive across launches. The supervisor keeps
	// this constant across daemon restarts; bare daemons mint a fresh id per boot.
	AppRunID string
	// AllowedOrigins are the browser origins granted CORS read access (see
	// DefaultAllowedOrigins). Overridden by AO_ALLOWED_ORIGINS.
	AllowedOrigins []string
	// Telemetry controls local/remote telemetry sinks.
	Telemetry TelemetryConfig
	// HarnessUpdateChecks lets the daemon compare installed harnesses with their
	// release sources over the network. AO_HARNESS_UPDATE_CHECKS=off disables
	// it for offline or policy-restricted machines.
	HarnessUpdateChecks bool
	// HarnessUpdateInterval is how often the daemon re-checks installed
	// harnesses after its startup check. AO_HARNESS_UPDATE_INTERVAL overrides
	// it; values below MinHarnessUpdateInterval are rejected.
	HarnessUpdateInterval time.Duration
	// UpdateWhileRunning lets a harness update run while the harness's
	// sessions stay open, when its installer keeps the running release usable
	// and the user confirms. AO_UPDATE_WHILE_RUNNING=off makes every update
	// wait for those sessions to end again.
	UpdateWhileRunning bool
	// VersionRefresh lets idle open sessions move to a harness release an
	// update installed while they ran. AO_VERSION_REFRESH=off is the kill
	// switch; the user's Settings toggle applies on top of it.
	VersionRefresh bool
	// VersionRefreshIdle is how long a session must be quiet before it moves,
	// so a warm prompt cache is not thrown away (AO_VERSION_REFRESH_IDLE).
	VersionRefreshIdle time.Duration
	// TUIVersionRefresh also restarts idle terminal sessions on a newly
	// installed release (AO_TUI_VERSION_REFRESH=off disables it).
	TUIVersionRefresh bool
	// UpdateWhenIdle lets a harness update that cannot run beside its sessions
	// wait until they are idle, then stop them, update and resume them,
	// instead of refusing while they run (AO_UPDATE_WHEN_IDLE=off disables it;
	// the older AO_WINDOWS_UPDATE_WHEN_IDLE is still read).
	UpdateWhenIdle bool
	// ManagedHarnessInstalls installs npm, Bun, uv and pipx harness updates
	// side by side under the AO data dir and switches to them atomically, so
	// no update touches files a running session uses
	// (AO_MANAGED_HARNESS_INSTALLS=off updates the installed copy in place).
	ManagedHarnessInstalls bool
	// PRWatch looks at the pull requests orchestrators watch
	// (AO_PR_WATCH=off disables it; workers' own PRs are still polled).
	PRWatch bool
	// StartupWorkingDirectory is the daemon process cwd before startup
	// normalizes it. The desktop uses this to identify dev daemons after the
	// process cwd is moved to the stable data dir.
	StartupWorkingDirectory string
	// GitLab carries the self-managed GitLab host allowlist and per-host
	// token overrides, loaded once at boot from environment variables.
	GitLab GitLabConfig
	// TrackerIntake gates the issue-intake observer daemon-wide
	// (AO_TRACKER_INTAKE).
	TrackerIntake bool
	// Client identifies which client this deployment serves (AO_CLIENT). It is
	// reported to clients through the settings API and gates nothing in the
	// daemon: the cloud offering (B2B/B2C, providers, billing) is decided per
	// organization by the cloud control plane.
	Client string
	// CloudOffering reports whether the cloud offering is available
	// (AO_CLOUD_OFFERING). It defaults to true; only an explicit false/0
	// switches it off. The settings service still requires a configured
	// control plane.
	CloudOffering bool
	// LocalOffering reports whether the local offering is available
	// (AO_LOCAL_OFFERING). It defaults to true; only an explicit false/0
	// switches it off.
	LocalOffering bool
	// CloudControlPlaneURL is the cloud control plane base URL
	// (AO_CLOUD_CONTROL_PLANE_URL). When set it must be an http(s) URL; empty
	// means no control plane is configured, which keeps the cloud offering off.
	CloudControlPlaneURL string
	LocalOnly            bool
	LocalOnlyForced      bool
	// AgentBrowserURL is the host's agent browser (AO_AGENT_BROWSER_URL): the
	// Chromium its sessions' agents drive, which clients show as the agent's
	// tab through /sessions/{id}/agent-browser. A loopback http URL; empty
	// means this host has none.
	AgentBrowserURL string
	// AgentBrowserToken is the agent browser's own credential
	// (AO_AGENT_BROWSER_TOKEN). The daemon adds it; clients never see it.
	AgentBrowserToken string
	// TerminateOnPRMerge is the daemon-wide default for whether worker sessions auto-terminate
	// when their PR is merged (AO_TERMINATE_ON_PR_MERGE). Nil falls back to hardcoded true.
	TerminateOnPRMerge *bool
	MemoryGuard        MemoryGuardConfig
}

// Memory guard modes (AO_MEMORY_GUARD); off is the default.
const (
	MemoryGuardOff     = "off"
	MemoryGuardObserve = "observe"
	MemoryGuardEnforce = "enforce"
)

// MemoryGuardConfig tunes the memory-pressure guard; zero values keep its defaults.
type MemoryGuardConfig struct {
	Mode         string
	PressureFile string
	MinBytes     uint64
	Sustain      time.Duration
	Recovery     time.Duration
	Interval     time.Duration
}

// Addr returns the host:port the HTTP server binds. It uses net.JoinHostPort so
// the result is correct for IPv6 literals as well as IPv4 / hostnames.
func (c Config) Addr() string {
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

// Load resolves configuration from the environment, applying defaults. It
// returns an error only for values that are present but malformed (e.g. a
// non-numeric AO_PORT); missing values fall back to defaults.
//
// Recognised variables:
//
//	AO_PORT              bind port           (default 3001)
//	AO_REQUEST_TIMEOUT   per-request timeout (Go duration > 0, default 60s)
//	AO_SHUTDOWN_TIMEOUT  shutdown deadline   (Go duration > 0, default 10s)
//	AO_INSTALLER_SHUTDOWN_TIMEOUT harness installer drain (Go duration > 0, default systeminstall.DefaultShutdownTimeout)
//	AO_RUN_FILE          running.json path   (default ~/.ao/running.json)
//	AO_DATA_DIR          durable state dir   (default ~/.ao/data)
//	AO_ALLOW_NEWER_SCHEMA open a database a newer AO migrated off|on (default off;
//	                     developer escape hatch for switching branches)
//	AO_AGENT             compatibility agent id (default claude-code)
//	AO_APP_RUN_ID        desktop-app launch id, set by the Electron supervisor
//	                     (default: a fresh id minted per daemon boot)
//	AO_ALLOWED_ORIGINS   CORS origins, comma-separated (default DefaultAllowedOrigins)
//	AO_TELEMETRY_EVENTS  local event capture off|on (default off)
//	AO_TELEMETRY_METRICS local metric capture off|on (default off)
//	AO_TELEMETRY_REMOTE  remote exporter off|posthog (default off)
//	AO_TELEMETRY_POSTHOG_KEY   PostHog project key
//	AO_TELEMETRY_POSTHOG_HOST  PostHog host (default DefaultTelemetryPostHogHost)
//	AO_TELEMETRY_RETENTION     local event retention (Go duration or days, default 30 days, min 1 day)
//	AO_GITLAB_ALLOWED_HOSTS    comma-separated self-managed GitLab hosts (each may include :port)
//	AO_GITLAB_HOST_TOKENS      host=token,host=token per-host token overrides
//	AO_CLIENT                  client identity reported to clients (trimmed, default empty)
//	AO_CLOUD_OFFERING          cloud offering off|on (default on)
//	AO_LOCAL_OFFERING          local offering off|on (default on)
//	AO_CLOUD_CONTROL_PLANE_URL cloud control plane base URL (trimmed, must be http(s))
//	AO_AGENT_BROWSER_URL       the host's agent browser (loopback http URL, default none)
//	AO_AGENT_BROWSER_TOKEN     that browser's credential (trimmed, required with AO_AGENT_BROWSER_URL)
//
// The bind host is not configurable: the daemon is loopback-only by design.
func Load() (Config, error) {
	cfg := Config{
		Host:            LoopbackHost,
		Port:            DefaultPort,
		RequestTimeout:  DefaultRequestTimeout,
		ShutdownTimeout: DefaultShutdownTimeout,
		Agent:           DefaultAgent,
		AllowedOrigins:  DefaultAllowedOrigins,
		Telemetry: TelemetryConfig{
			Remote:      TelemetryRemoteOff,
			PostHogHost: DefaultTelemetryPostHogHost,
		},
		CloudOffering:          true,
		LocalOffering:          true,
		HarnessUpdateChecks:    true,
		HarnessUpdateInterval:  DefaultHarnessUpdateInterval,
		UpdateWhileRunning:     true,
		VersionRefresh:         true,
		VersionRefreshIdle:     DefaultVersionRefreshIdle,
		TUIVersionRefresh:      true,
		UpdateWhenIdle:         true,
		ManagedHarnessInstalls: true,
		PRWatch:                true,
	}

	if raw := os.Getenv("AO_PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil {
			return Config{}, errors.Errorf("invalid AO_PORT %q: %w", raw, err)
		}
		if port < 1 || port > 65535 {
			return Config{}, errors.Errorf("invalid AO_PORT %d: out of range 1-65535", port)
		}
		cfg.Port = port
	}

	if raw := os.Getenv("AO_REQUEST_TIMEOUT"); raw != "" {
		d, err := parsePositiveDuration("AO_REQUEST_TIMEOUT", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.RequestTimeout = d
	}

	if raw := os.Getenv("AO_SHUTDOWN_TIMEOUT"); raw != "" {
		d, err := parsePositiveDuration("AO_SHUTDOWN_TIMEOUT", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.ShutdownTimeout = d
	}

	if raw := os.Getenv("AO_INSTALLER_SHUTDOWN_TIMEOUT"); raw != "" {
		d, err := parsePositiveDuration("AO_INSTALLER_SHUTDOWN_TIMEOUT", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.InstallerShutdownTimeout = d
	}

	if raw := os.Getenv("AO_AGENT"); raw != "" {
		cfg.Agent = raw
	}

	// A missing AO_APP_RUN_ID means nothing is supervising this daemon, so this
	// boot IS the run: mint an id rather than leaving it empty, which would make
	// every boot share one run id and defeat orphan detection entirely.
	if raw := os.Getenv("AO_APP_RUN_ID"); raw != "" {
		cfg.AppRunID = raw
	} else {
		cfg.AppRunID = newAppRunID()
	}

	if raw, ok := os.LookupEnv("AO_ALLOWED_ORIGINS"); ok && raw != "" {
		// Explicit override replaces the defaults entirely so a deployment can
		// also narrow the list. The "null" origin is rejected, never silently
		// dropped: an operator allowing it would open the no-auth daemon to
		// every sandboxed iframe on the web.
		origins := make([]string, 0, 4)
		for _, origin := range strings.Split(raw, ",") {
			origin = strings.TrimSpace(origin)
			if origin == "" {
				continue
			}
			if origin == "null" || origin == "*" {
				return Config{}, errors.Errorf("invalid AO_ALLOWED_ORIGINS entry %q: wildcard and null origins are not allowed", origin)
			}
			origins = append(origins, origin)
		}
		cfg.AllowedOrigins = origins
	}

	if raw, present := os.LookupEnv("AO_HARNESS_UPDATE_CHECKS"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_HARNESS_UPDATE_CHECKS", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.HarnessUpdateChecks = v
	}
	if raw, present := os.LookupEnv("AO_UPDATE_WHILE_RUNNING"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_UPDATE_WHILE_RUNNING", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.UpdateWhileRunning = v
	}
	if raw, present := os.LookupEnv("AO_VERSION_REFRESH"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_VERSION_REFRESH", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.VersionRefresh = v
	}
	if raw, present := os.LookupEnv("AO_TUI_VERSION_REFRESH"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_TUI_VERSION_REFRESH", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.TUIVersionRefresh = v
	}
	for _, name := range []string{"AO_WINDOWS_UPDATE_WHEN_IDLE", "AO_UPDATE_WHEN_IDLE"} {
		if raw, present := os.LookupEnv(name); present && strings.TrimSpace(raw) != "" {
			v, err := parseToggleEnv(name, raw)
			if err != nil {
				return Config{}, err
			}
			cfg.UpdateWhenIdle = v
		}
	}
	if raw, present := os.LookupEnv("AO_PR_WATCH"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_PR_WATCH", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.PRWatch = v
	}
	if raw, present := os.LookupEnv("AO_MANAGED_HARNESS_INSTALLS"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_MANAGED_HARNESS_INSTALLS", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.ManagedHarnessInstalls = v
	}
	if raw, present := os.LookupEnv("AO_VERSION_REFRESH_IDLE"); present && strings.TrimSpace(raw) != "" {
		d, err := parsePositiveDuration("AO_VERSION_REFRESH_IDLE", strings.TrimSpace(raw))
		if err != nil {
			return Config{}, err
		}
		cfg.VersionRefreshIdle = d
	}
	if raw, present := os.LookupEnv("AO_HARNESS_UPDATE_INTERVAL"); present && strings.TrimSpace(raw) != "" {
		d, err := parsePositiveDuration("AO_HARNESS_UPDATE_INTERVAL", strings.TrimSpace(raw))
		if err != nil {
			return Config{}, err
		}
		if d < MinHarnessUpdateInterval {
			return Config{}, errors.Errorf("invalid AO_HARNESS_UPDATE_INTERVAL %q: must be at least %s", raw, MinHarnessUpdateInterval)
		}
		cfg.HarnessUpdateInterval = d
	}
	if raw, present := os.LookupEnv(EnvTerminateOnPRMerge); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv(EnvTerminateOnPRMerge, raw)
		if err != nil {
			return Config{}, err
		}
		cfg.TerminateOnPRMerge = &v
	}
	guard, err := loadMemoryGuard()
	if err != nil {
		return Config{}, err
	}
	cfg.MemoryGuard = guard
	if raw, present := os.LookupEnv("AO_TELEMETRY_EVENTS"); present && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_TELEMETRY_EVENTS", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.Telemetry.Events = v
		cfg.Telemetry.EventsExplicit = true
	}
	if raw := os.Getenv("AO_TELEMETRY_METRICS"); raw != "" {
		v, err := parseToggleEnv("AO_TELEMETRY_METRICS", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.Telemetry.Metrics = v
	}
	if raw := os.Getenv("AO_TELEMETRY_REMOTE"); raw != "" {
		remote, err := parseTelemetryRemote(raw)
		if err != nil {
			return Config{}, errors.Errorf("invalid AO_TELEMETRY_REMOTE %q: %w", raw, err)
		}
		cfg.Telemetry.Remote = remote
	}
	if raw := os.Getenv("AO_TELEMETRY_POSTHOG_KEY"); raw != "" {
		cfg.Telemetry.PostHogKey = raw
	}
	if raw := os.Getenv("AO_TELEMETRY_POSTHOG_HOST"); raw != "" {
		cfg.Telemetry.PostHogHost = raw
	}
	if raw := os.Getenv("AO_TELEMETRY_DISABLED_EVENTS"); raw != "" {
		cfg.Telemetry.DisabledEvents = parseTelemetryDisabledEvents(raw)
	}
	if raw := os.Getenv("AO_TELEMETRY_APP_VERSION"); raw != "" {
		cfg.Telemetry.AppVersion = strings.TrimSpace(raw)
	}
	if raw := os.Getenv("AO_SENTRY_DSN"); raw != "" {
		cfg.Telemetry.SentryDSN = strings.TrimSpace(raw)
	}
	if raw := os.Getenv("AO_TELEMETRY_RETENTION"); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil {
			days, derr := strconv.Atoi(raw)
			if derr != nil || days < 1 || uint64(days) > uint64((1<<63-1)/(24*time.Hour)) {
				return Config{}, errors.Errorf("invalid AO_TELEMETRY_RETENTION %q: must be a Go duration (e.g. 720h) or a number of days", raw)
			}
			d = time.Duration(days) * 24 * time.Hour
		}
		if d < 24*time.Hour {
			return Config{}, errors.Errorf("invalid AO_TELEMETRY_RETENTION %q: minimum is 1 day (24h)", raw)
		}
		cfg.Telemetry.LocalRetention = d
	}

	if raw, ok := os.LookupEnv("AO_GITLAB_ALLOWED_HOSTS"); ok && raw != "" {
		hosts := make([]string, 0, 4)
		for _, h := range strings.Split(raw, ",") {
			h = strings.TrimSpace(h)
			if h == "" {
				continue
			}
			hosts = append(hosts, h)
		}
		cfg.GitLab.AllowedHosts = hosts
	}

	if raw, ok := os.LookupEnv("AO_GITLAB_HOST_TOKENS"); ok && raw != "" {
		tokens, err := parseHostTokenMap("AO_GITLAB_HOST_TOKENS", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.GitLab.HostTokens = tokens
	}

	if raw, ok := os.LookupEnv("AO_TRACKER_INTAKE"); ok && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_TRACKER_INTAKE", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.TrackerIntake = v
	}

	if raw, ok := os.LookupEnv("AO_ALLOW_NEWER_SCHEMA"); ok && strings.TrimSpace(raw) != "" {
		v, err := parseToggleEnv("AO_ALLOW_NEWER_SCHEMA", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.AllowNewerSchema = v
	}

	if raw := os.Getenv("AO_CLIENT"); raw != "" {
		cfg.Client = strings.TrimSpace(raw)
	}
	if raw := os.Getenv("AO_CLOUD_OFFERING"); raw != "" {
		v, err := parseToggleEnv("AO_CLOUD_OFFERING", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.CloudOffering = v
	}
	if raw := os.Getenv("AO_LOCAL_OFFERING"); raw != "" {
		v, err := parseToggleEnv("AO_LOCAL_OFFERING", raw)
		if err != nil {
			return Config{}, err
		}
		cfg.LocalOffering = v
	}
	// The control-plane URL is public client configuration (like the WorkOS
	// client id), so it ships as a baked default and the env var is only a
	// development override. Users never configure it: cloud is on for everyone
	// a control plane is configured for.
	cfg.CloudControlPlaneURL = defaultCloudControlPlaneURL
	if raw := os.Getenv("AO_CLOUD_CONTROL_PLANE_URL"); strings.TrimSpace(raw) != "" {
		u, err := parseCloudControlPlaneURL(raw)
		if err != nil {
			return Config{}, err
		}
		cfg.CloudControlPlaneURL = u
	}

	// An AO session process carries the service URL (so `ao browser` knows a
	// remote browser exists) but not its token: its daemon holds the token and
	// gates every command. Such a process never serves the agent browser.
	sessionProcess := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY")) != "" &&
		strings.TrimSpace(os.Getenv("AO_AGENT_BROWSER_TOKEN")) == ""
	if raw := strings.TrimSpace(os.Getenv("AO_AGENT_BROWSER_URL")); raw != "" && !sessionProcess {
		u, err := parseAgentBrowserURL(raw)
		if err != nil {
			return Config{}, err
		}
		cfg.AgentBrowserURL = u
		cfg.AgentBrowserToken = strings.TrimSpace(os.Getenv("AO_AGENT_BROWSER_TOKEN"))
		if cfg.AgentBrowserToken == "" {
			return Config{}, errors.Errorf("AO_AGENT_BROWSER_URL is set but AO_AGENT_BROWSER_TOKEN is empty: the agent browser refuses every request without its token")
		}
	}

	stateDir, dataDir, runFile, err := ResolvePaths()
	if err != nil {
		return Config{}, err
	}
	cfg.StateDir, cfg.DataDir, cfg.RunFilePath = stateDir, dataDir, runFile

	if raw := strings.TrimSpace(os.Getenv(EnvLocalOnly)); raw != "" {
		if cfg.LocalOnlyForced, err = parseToggleEnv(EnvLocalOnly, raw); err != nil {
			return Config{}, err
		}
	}
	if cfg.LocalOnlyForced || LocalOnlySaved(dataDir) {
		cfg.applyLocalOnly()
	}
	return cfg, nil
}

// EnvLocalOnly turns Local only on, whatever is saved.
const EnvLocalOnly = "AO_LOCAL_ONLY"

const localOnlyFile = "local_only"

func (c *Config) applyLocalOnly() {
	c.LocalOnly = true
	c.Telemetry.Remote = TelemetryRemoteOff
	c.Telemetry.SentryDSN = ""
	c.CloudOffering = false
	c.CloudControlPlaneURL = ""
	c.HarnessUpdateChecks = false
}

// LocalOnlySaved reports the choice saved in dataDir; one that cannot be read counts as on.
func LocalOnlySaved(dataDir string) bool {
	_, err := os.Stat(filepath.Join(dataDir, localOnlyFile))
	return !errors.Is(err, fs.ErrNotExist)
}

// SaveLocalOnly saves the choice; a daemon follows it from its next start.
func SaveLocalOnly(dataDir string, on bool) error {
	path := filepath.Join(dataDir, localOnlyFile)
	if !on {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return errors.Errorf("turn Local only off: %w", err)
		}
		return nil
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return errors.Errorf("turn Local only on: %w", err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		return errors.Errorf("turn Local only on: %w", err)
	}
	return nil
}

// telemetryEnvKeys are the variables the desktop stamps on the daemon so it
// exports product telemetry. Startup consumes them before scrubbing.
var telemetryEnvKeys = []string{
	"AO_TELEMETRY_CI",
	"AO_TELEMETRY_EVENTS",
	"AO_TELEMETRY_METRICS",
	"AO_TELEMETRY_REMOTE",
	"AO_TELEMETRY_POSTHOG_KEY",
	"AO_TELEMETRY_POSTHOG_HOST",
	"AO_TELEMETRY_DISABLED_EVENTS",
	"AO_TELEMETRY_APP_VERSION",
	"AO_SENTRY_DSN",
}

// ScrubTelemetryEnv removes the telemetry export variables from the process
// environment after Load has consumed them. Every child the daemon starts
// (terminal shells, ACP agents, git) inherits os.Environ(), so without this
// an agent working on the AO repo that boots a test daemon with a scratch
// AO_DATA_DIR inherits the export settings and the host app's version, mints a
// fresh install id, and reports to the production PostHog project as a new
// install. The daemon keeps its own copy of the settings in Config.
func ScrubTelemetryEnv() {
	for _, key := range telemetryEnvKeys {
		_ = os.Unsetenv(key)
	}
}

// ParseToggle parses boolean toggle strings (on/true/1/yes vs off/false/0/no).
func ParseToggle(name, raw string) (bool, error) {
	return parseToggleEnv(name, raw)
}

func parseToggleEnv(name, raw string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "on", "true", "1", "yes":
		return true, nil
	case "off", "false", "0", "no":
		return false, nil
	default:
		return false, errors.Errorf("%s must be off|on", name)
	}
}

func parseTelemetryRemote(raw string) (TelemetryRemote, error) {
	switch TelemetryRemote(strings.ToLower(strings.TrimSpace(raw))) {
	case TelemetryRemoteOff:
		return TelemetryRemoteOff, nil
	case TelemetryRemotePostHog:
		return TelemetryRemotePostHog, nil
	default:
		return "", errors.Errorf("must be off|posthog")
	}
}

// parseTelemetryDisabledEvents reads the comma-separated kill-switch list.
// Unlike the other telemetry env vars this never fails: an unparseable or
// misspelled entry must not stop the daemon from booting, because the whole
// point of the switch is to be usable in a hurry during an incident. An entry
// that matches no event name is simply inert.
func parseTelemetryDisabledEvents(raw string) []string {
	var names []string
	for _, part := range strings.Split(raw, ",") {
		if name := strings.TrimSpace(part); name != "" {
			names = append(names, name)
		}
	}
	return names
}

// parseHostTokenMap parses a host=token,host=token map. Whitespace around
// entries, hosts, and tokens is trimmed. Empty entries and entries without an
// equals sign are skipped. A token containing an equals sign is rejected as
// ambiguous (a token value with embedded '=' would be indistinguishable from
// a malformed entry).
func parseHostTokenMap(name, raw string) (map[string]string, error) {
	tokens := make(map[string]string, 4)
	for _, entry := range strings.Split(raw, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		eq := strings.IndexByte(entry, '=')
		if eq < 0 {
			continue // skip entries without an equals sign
		}
		host := strings.TrimSpace(entry[:eq])
		token := strings.TrimSpace(entry[eq+1:])
		if host == "" {
			continue
		}
		// Reject tokens containing '=' — they would be ambiguous on re-parse
		// and likely indicate a malformed entry (e.g. host=token=with=equals).
		if strings.ContainsRune(token, '=') {
			return nil, errors.Errorf("invalid %s entry %q: token contains '='", name, entry)
		}
		tokens[host] = token
	}
	return tokens, nil
}

// parseCloudControlPlaneURL validates the cloud control plane base URL. Only
// http(s) with a host is accepted: clients dial this value, so a stray scheme
// or a bare host (which url.Parse reads as a path) must fail boot loudly
// rather than surface later as an unreachable cloud.
func parseCloudControlPlaneURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", errors.Errorf("invalid AO_CLOUD_CONTROL_PLANE_URL %q: %w", raw, err)
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.Errorf("invalid AO_CLOUD_CONTROL_PLANE_URL %q: must be an http(s) URL", raw)
	}
	return trimmed, nil
}

// parseAgentBrowserURL accepts only a loopback http URL: the daemon proxies
// to it with clients' requests, so it must never reach another machine.
func parseAgentBrowserURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.Errorf("invalid AO_AGENT_BROWSER_URL %q: %w", raw, err)
	}
	host := u.Hostname()
	ip := net.ParseIP(host)
	loopback := strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback()
	if u.Scheme != "http" || u.User != nil || u.RawQuery != "" || !loopback {
		return "", errors.Errorf("invalid AO_AGENT_BROWSER_URL %q: must be a loopback http URL without credentials or query", raw)
	}
	return strings.TrimRight(raw, "/"), nil
}

func loadMemoryGuard() (MemoryGuardConfig, error) {
	guard := MemoryGuardConfig{Mode: MemoryGuardOff}
	if raw := strings.ToLower(strings.TrimSpace(os.Getenv("AO_MEMORY_GUARD"))); raw != "" {
		switch raw {
		case MemoryGuardOff, MemoryGuardObserve, MemoryGuardEnforce:
			guard.Mode = raw
		default:
			return MemoryGuardConfig{}, errors.Errorf("AO_MEMORY_GUARD must be off|observe|enforce")
		}
	}
	guard.PressureFile = strings.TrimSpace(os.Getenv("AO_MEMORY_GUARD_PRESSURE_FILE"))
	if raw := strings.TrimSpace(os.Getenv("AO_MEMORY_GUARD_MIN_MB")); raw != "" {
		mb, err := strconv.ParseUint(raw, 10, 32)
		if err != nil || mb == 0 {
			return MemoryGuardConfig{}, errors.Errorf("invalid AO_MEMORY_GUARD_MIN_MB %q: must be a positive whole number", raw)
		}
		guard.MinBytes = mb << 20
	}
	for name, dst := range map[string]*time.Duration{
		"AO_MEMORY_GUARD_SUSTAIN":  &guard.Sustain,
		"AO_MEMORY_GUARD_RECOVERY": &guard.Recovery,
		"AO_MEMORY_GUARD_INTERVAL": &guard.Interval,
	} {
		if raw := strings.TrimSpace(os.Getenv(name)); raw != "" {
			d, err := parsePositiveDuration(name, raw)
			if err != nil {
				return MemoryGuardConfig{}, err
			}
			*dst = d
		}
	}
	return guard, nil
}

// parsePositiveDuration rejects zero and negative durations: a zero
// RequestTimeout would expire every request instantly, and a non-positive
// ShutdownTimeout would defeat graceful shutdown.
func parsePositiveDuration(name, raw string) (time.Duration, error) {
	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, errors.Errorf("invalid %s %q: %w", name, raw, err)
	}
	if d <= 0 {
		return 0, errors.Errorf("invalid %s %q: must be > 0", name, raw)
	}
	return d, nil
}

// newAppRunID mints the fallback launch id used when no supervising app
// supplied one. Randomness (not a timestamp or PID) is what guarantees two
// boots never collide, which is what orphan detection relies on. A failure to
// read entropy falls back to the boot time — worse, but still monotonic enough
// to distinguish runs, and never worth refusing to start the daemon over.
func newAppRunID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return "apprun-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return "apprun-" + hex.EncodeToString(buf)
}

// resolveRunFilePath picks where running.json lives. An explicit AO_RUN_FILE
// wins; otherwise it sits under the canonical AO home directory so the CLI and
// Electron supervisor share one handshake location.
func resolveRunFilePath() (string, error) {
	if p, ok := os.LookupEnv("AO_RUN_FILE"); ok && p != "" {
		return absOverride("AO_RUN_FILE", p)
	}
	stateDir, err := defaultStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(stateDir, "running.json"), nil
}

// resolveDataDir picks where durable state (the SQLite DB) lives. An explicit
// AO_DATA_DIR wins; otherwise it defaults under the same canonical AO home
// directory as the run-file.
func resolveDataDir() (string, error) {
	if p, ok := os.LookupEnv("AO_DATA_DIR"); ok && p != "" {
		return absOverride("AO_DATA_DIR", p)
	}
	stateDir, err := defaultStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(stateDir, "data"), nil
}

func defaultStateDir() (string, error) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return "", errors.Errorf("resolve state dir: %w", err)
	}
	return filepath.Join(homeDir, ".ao"), nil
}

// absOverride resolves an explicit AO_DATA_DIR/AO_RUN_FILE override to an
// absolute path against the process's launch cwd. The daemon chdir's into its
// data dir at startup (see stabilizeWorkingDirectory), so a relative override
// left as-is would be re-resolved against the new cwd and double-nest state
// (e.g. AO_DATA_DIR=data -> <cwd>/data/data). Absolutizing here keeps the path
// stable regardless of the later chdir.
func absOverride(name, p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", errors.Errorf("resolve %s %q: %w", name, p, err)
	}
	return abs, nil
}

// ResolvePaths resolves state paths without parsing unrelated daemon settings.
func ResolvePaths() (stateDir, dataDir, runFile string, err error) {
	dataDir, err = resolveDataDir()
	if err != nil {
		return
	}
	runFile, err = resolveRunFilePath()
	if err != nil {
		return
	}
	stateDir = filepath.Dir(dataDir)
	if os.Getenv("AO_DATA_DIR") != "" {
		stateDir = dataDir
	}
	return
}

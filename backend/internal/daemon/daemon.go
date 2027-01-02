// Package daemon owns the Agent Orchestrator backend process: config loading,
// loopback HTTP serving, durable storage, CDC fan-out, lifecycle wiring, and
// graceful shutdown.
package daemon

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/reposetup"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	agyagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	claudecodeagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	codexagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	grokagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/grok"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agentaccount"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/dockeragentacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/opencodev2acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	chatdriverregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/cuadriver"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/ptyexec"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/runtimeselect"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/systemexec"
	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry/policyauthority"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/attention"
	"github.com/aoagents/agent-orchestrator/backend/internal/autoreview"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserstream"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/clienttz"
	"github.com/aoagents/agent-orchestrator/backend/internal/codexops"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/daemon/supervisor"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/forgecli"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostupdate"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/lend"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecyclelog"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
	"github.com/aoagents/agent-orchestrator/backend/internal/notifytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	usagepipeline "github.com/aoagents/agent-orchestrator/backend/internal/observe/usage"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/presence"
	"github.com/aoagents/agent-orchestrator/backend/internal/preview"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	"github.com/aoagents/agent-orchestrator/backend/internal/push"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentmcp"
	awakesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/awake"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/botmention"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudsuggest"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/codexplugins"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/connectors"
	devimportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/devimport"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/dictation"
	fsbrowsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/fsbrowser"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/githubpat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/hookprocess"
	importsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/importer"
	linkpreviewsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/linkpreview"
	notificationsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/notification"
	orchestratorevent "github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/panes"
	prsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/pr"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	prpreviewsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/prpreview"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionfolder"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionimport"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellagent"
	shelltermsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/slacksend"
	subagentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/subagent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systemcheck"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/terminaltitle"
	usagesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/usage"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/terminal"
	"github.com/aoagents/agent-orchestrator/backend/internal/webhook"
	chatdriveracp "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver"
)

// usageReconcileTick is the safety-net interval for the usage pipeline
// reconcile: hookless resume transcripts and silently lost fsnotify watches
// are healed on this cadence even when no event or hook fires.
const usageReconcileTick = 3 * time.Minute

// previewIdlePollInterval is how often the preview poller re-lists sessions
// while it watches no preview. A session change brings it back to its 250 ms
// interval at once, so this only backs that up.
const previewIdlePollInterval = 5 * time.Second

const chatHibernateSweepTick = 30 * time.Second

// claudeInChromeCheckTick is how often a change to Claude's own Claude in
// Chrome setting is looked for.
const claudeInChromeCheckTick = 15 * time.Second

// workspaceCleanupSweepTick paces the terminated-session cleanup reconcile.
// Its work is retry and bookkeeping, not anything a user waits on.
const workspaceCleanupSweepTick = 10 * time.Minute

// usageLimitIdleRescan is how often the usage-limit loop scans while no turn is
// armed or resuming, no account handoff is in flight, and handoff is off.
// Arming a turn or turning handoff on wakes the loop at once, so this only
// backs those up.
const usageLimitIdleRescan = 30 * time.Second
const usageLimitIdleStartOffset = 9 * time.Second

// sentryEnvironment maps the daemon's app version to a Sentry environment so a
// nightly/edge build's issues do not mix with stable release health.
func sentryEnvironment(version string) string {
	v := strings.ToLower(strings.TrimSpace(version))
	switch {
	case v == "":
		return "unknown"
	case strings.Contains(v, "nightly"):
		return "nightly"
	case strings.Contains(v, "edge") || strings.Contains(v, "pr"):
		return "development"
	default:
		return "stable"
	}
}

// publishedVersion matches a release-stamped stable (0.14.10), release
// candidate (0.15.8-rc.1) or nightly (0.14.11-nightly.202611100625) version,
// the same pattern as the desktop app (frontend/src/shared/sentry-config.ts).
// A release candidate reports as stable (sentryEnvironment).
var publishedVersion = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-nightly\.\d{12}|-rc\.\d+)?$`)

// publishedSentryDSN keeps Sentry off for any version that is not a published
// stable, release candidate or nightly build (an edge, PR, forked or unversioned copy). The
// desktop app also withholds the DSN from self-built copies.
func publishedSentryDSN(dsn, version string) string {
	if publishedVersion.MatchString(strings.TrimSpace(version)) {
		return dsn
	}
	return ""
}

// Session Manager asserts the terminal input gate's optional capabilities at
// runtime: a signature drift compiles but silently turns the send guard's
// keystroke fence off (#5711).
var _ interface {
	sessionmanager.TerminalInputGate
	sessionmanager.TerminalInputObserver
	sessionmanager.TerminalInputFencer
	sessionmanager.TerminalInputForgetter
} = (*terminal.Manager)(nil)

// daemonShutdownContext separates worker cancellation from signal cleanup.
// Keep stopSignals deferred until restoration and all shutdown stages finish:
// a second SIGTERM must not restore the default process-termination behavior.
func daemonShutdownContext() (ctx context.Context, cancelWorkers, stopSignals context.CancelFunc) {
	signalCtx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	ctx, cancelWorkers = context.WithCancel(signalCtx)
	return ctx, cancelWorkers, stopSignals
}

// Run starts the daemon and blocks until it exits. SIGINT/SIGTERM drive
// graceful shutdown through the HTTP server and background workers.
func Run(buildVersion string, taskStatus controllers.TaskStatusFunc) (retErr error) {
	// ao.daemon.ready's steps start here, so config loading and data
	// directory preparation count toward the prepare step.
	steps := newStartupSteps(time.Now(), time.Now)
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if cfg.LocalOnlyForced {
		if err := config.SaveLocalOnly(cfg.DataDir, true); err != nil {
			return err
		}
	}
	cfg.Telemetry.AppVersion = telemetryAppVersion(cfg.Telemetry.AppVersion, buildVersion)
	cfg.Telemetry.IsCI, cfg.Telemetry.IsContainer = telemetryadapter.DetectExecutionEnvironment()
	// Children inherit os.Environ(); the export settings stay in cfg only.
	config.ScrubTelemetryEnv()
	// A daemon started from an AO shell tab must not pass that tab's marker to
	// the agents it launches, or none of them would name itself to the daemon.
	// Shell tabs set it again explicitly.
	_ = os.Unsetenv(caller.ShellTerminalEnv)
	if cwd, err := os.Getwd(); err == nil {
		cfg.StartupWorkingDirectory = cwd
	}
	if err := stabilizeWorkingDirectory(cfg.DataDir); err != nil {
		return err
	}
	ignoreBrokenPipeSignal()

	// Persistent lifecycle record under <dataDir>/logs. stderr belongs to the
	// desktop app and is lost with it, so without this a daemon exit or crash
	// left no evidence of why.
	// Beside the desktop's logs (normally ~/.ao/logs), next to running.json.
	logRoot := cfg.DataDir
	if cfg.RunFilePath != "" {
		logRoot = filepath.Dir(cfg.RunFilePath)
	}
	lifecycle := lifecyclelog.Open(logRoot, cfg.Telemetry.AppVersion)
	startedAt := time.Now()
	startFields := lifecyclelog.ProcessContext()
	startFields["owner"] = os.Getenv("AO_OWNER")
	startFields["port"] = cfg.Port
	if err := lifecycle.InstallCrashOutput(); err != nil {
		startFields["crashOutput"] = "unavailable"
	}
	lifecycle.Record("daemon_start", startFields)
	defer func() {
		fields := map[string]any{"uptimeMs": time.Since(startedAt).Milliseconds()}
		if recovered := recover(); recovered != nil {
			fields["panic"] = true
			lifecycle.RecordError("daemon_exit", errors.Errorf("panic: %v", recovered), fields)
			panic(recovered)
		}
		if retErr != nil {
			lifecycle.RecordError("daemon_exit", retErr, fields)
			return
		}
		lifecycle.Record("daemon_exit", fields)
	}()

	log, openLogFile := newDaemonLogger()
	var browserRuntimeToken string
	if os.Getenv(browserruntime.RuntimeTokenStdinEnv) == "1" {
		browserRuntimeToken, err = browserruntime.ReadRuntimeToken(os.Stdin)
		if err != nil {
			return err
		}
	}
	if browserRuntimeToken == "" {
		browserRuntimeToken, err = browserruntime.NewToken()
		if err != nil {
			return err
		}
	}
	browserAuthority := browsersvc.NewAuthority()
	browserBroker := browserruntime.New(log, browserRuntimeToken)
	chrome := newChromeMode(cfg, log)
	lender := lend.New(cfg.DataDir, log)
	browserLifecycle := browsersvc.Lifecycle{Panel: browserBroker, Lender: lender}
	if chrome != nil {
		browserLifecycle = chrome.lifecycle(browserBroker, lender)
	}
	browserStreamBroker := browserstream.New(log, browserRuntimeToken)

	// Fail fast only if a daemon is genuinely still serving the recorded port.
	// CheckStale confirms the run-file's PID is alive, but that alone is not
	// proof a predecessor owns the port: the file leaks when the daemon is hard
	// killed without a graceful shutdown (the norm on Windows, where the desktop
	// supervisor can only TerminateProcess it), and Windows reuses the recorded
	// PID for unrelated processes. So a "live" PID is verified against an actual
	// /healthz probe; a run-file left by a crashed/hard-killed/reused-PID
	// predecessor is treated as stale and overwritten when the new server starts.
	if live, err := runfile.CheckStale(cfg.RunFilePath); err != nil {
		return errors.Errorf("inspect run-file: %w", err)
	} else if live != nil && runFileOwnerServing(&http.Client{Timeout: staleProbeTimeout}, config.LoopbackHost, live) {
		return errors.Errorf("daemon already running (pid %d, port %d); refusing to start", live.PID, live.Port)
	}

	// Take the data-directory lock before touching SQLite. The run-file check
	// above only proves nobody else owns this port/run file; it says nothing
	// about the data dir, so a second daemon with a different AO_PORT/AO_RUN_FILE
	// but the same AO_DATA_DIR would otherwise open and hot-migrate the database
	// underneath the first daemon, invalidating its prepared statements against
	// the new schema (issue #3716). The lock is scoped to the data dir alone and
	// is held until Run returns; a crashed holder's lock is dropped by the OS, so
	// a successor reclaims it with no stale-lock bookkeeping.
	//
	// A desktop takeover spawns this daemon as soon as the old one's /healthz
	// goes dark, which happens when its shutdown starts. With T = ShutdownTimeout
	// and I = installerShutdownTimeout, capped shutdown takes at most 7T+I+18s:
	//   - the HTTP drain and six stages capped at T each: failure dispatcher,
	//     background workers, agent-switch workers, Codex account-switch workers,
	//     chat StopAll, LAN listener; the harness installer gets I;
	//   - fixed caps: 5s agent-switch fault enqueue, 3s `tailscale serve off`,
	//     5s closed-lid lease release plus 3s caffeinate exit (keep-awake), and
	//     a 2s Sentry flush.
	// Wait 8T+I+18s (382s by default), one stage of margin. Run's uncapped waits
	// (startup reconcile, preview servers, chat side stops, usage, pricing,
	// lifecycle stack) are not covered: a predecessor stuck in one past the
	// wait still makes this daemon exit 75.
	installerShutdownTimeout := max(cfg.ShutdownTimeout, cmp.Or(cfg.InstallerShutdownTimeout, systeminstall.DefaultShutdownTimeout()))
	steps.done(stepPrepare)
	dataDirLock, err := lockDataDir(context.Background(), cfg.DataDir, dataDirTakeoverWait(cfg.ShutdownTimeout, installerShutdownTimeout), log)
	if err != nil {
		return err
	}
	steps.done(stepLockWait)
	openLogFile(cfg.DataDir)
	defer func() { _ = dataDirLock.Release() }()

	// Only the exclusive daemon can reclaim profiles left by an interrupted helper.
	if dataDirLock != nil {
		if err := os.RemoveAll(sessionmanager.BackgroundTaskRoot(cfg.DataDir)); err != nil {
			log.Warn("remove abandoned background task workspaces", "err", err)
		}
	}

	// Open the durable store and bring up the CDC substrate: DB triggers capture
	// changes into change_log, the poller tails it, and the broadcaster fans
	// events out to live transports.
	store, err := openStore(cfg, log)
	if err != nil {
		return err
	}
	defer func() { _ = store.Close() }()
	if _, err := store.RequeueClaimedReports(context.Background()); err != nil {
		return errors.Errorf("recover report delivery claims: %w", err)
	}
	steps.done(stepStoreOpen)
	// Warm the first session list's pages while the rest of boot runs. Stopped
	// and waited for before the store closes (defers run in reverse order).
	warmCtx, stopWarm := context.WithTimeout(context.Background(), sessionListWarmupTimeout)
	warmDone := make(chan struct{})
	go func() {
		defer close(warmDone)
		warmSessionListReads(warmCtx, store, cfg.DataDir, log)
	}()
	defer func() {
		stopWarm()
		<-warmDone
	}()
	// Refresh the embedded using-ao skill into the data dir so worker sessions
	// in any project can read the ao CLI catalog from a stable absolute path.
	// Non-fatal: the skill is an enhancement over `ao --help`, not required.
	if err := skillassets.Install(cfg.DataDir); err != nil {
		log.Warn("install AO skills", "err", err)
	}
	// Before any session starts: an AppImage remounts under a new path on every
	// launch, so sessions get a link under the data dir that follows it.
	if err := agentlaunch.UseStableExecutable(cfg.DataDir, os.Getenv); err != nil {
		log.Warn("link a stable ao for sessions of this AppImage", "err", err)
	}

	// The app owns the user's "Share error events" choice and writes it to the
	// policy file. It gates Sentry capture only: product telemetry answers to
	// AO_TELEMETRY_EVENTS alone, as documented.
	telemetryPolicy := policyauthority.New(filepath.Join(cfg.DataDir, policyauthority.FileName))
	sentryobs.SetPolicyCheck(func(ctx context.Context) bool {
		return telemetryPolicy.EventsAllowed(ctx, cfg.Telemetry.Events, cfg.Telemetry.EventsExplicit)
	})
	defer sentryobs.SetPolicyCheck(nil)
	telemetrySink, telemetryIdentity, remoteTelemetryActive := newTelemetrySink(cfg, store, log)
	configureUsageRecording(cfg, store, telemetryIdentity)
	recordSlowWriteLocks(store, telemetrySink)
	defer func() { _ = telemetrySink.Close(context.Background()) }()
	var exportSuppressed func() bool
	if telemetryIdentity != nil {
		exportSuppressed = telemetryIdentity.ExportSuppressed
	}
	defer failuretelemetry.Install(telemetrySink, exportSuppressed)()
	installID := ""
	if telemetryIdentity != nil {
		installID = telemetryIdentity.Snapshot().InstallID
	}
	// Initialize daemon Sentry once so a later policy opt-in works without a
	// restart. The policy gate is checked before every capture. An unavailable
	// install ID omits the tag without disabling error reporting.
	if err := sentryobs.Init(sentryobs.Config{
		DSN:         publishedSentryDSN(cfg.Telemetry.SentryDSN, cfg.Telemetry.AppVersion),
		InstallID:   installID,
		Release:     cfg.Telemetry.AppVersion,
		Environment: sentryEnvironment(cfg.Telemetry.AppVersion),
	}); err != nil {
		log.Warn("daemon sentry disabled", "err", err)
	}
	defer sentryobs.Flush(2 * time.Second)
	telemetrySink.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.daemon.started",
		Source:     "daemon",
		OccurredAt: time.Now().UTC(),
		Level:      ports.TelemetryLevelInfo,
		Payload: map[string]any{
			"port":  cfg.Port,
			"agent": cfg.Agent,
		},
	})
	emitInstallLifecycleEvents(cfg, telemetryIdentity, telemetrySink, storeHasPriorState(store), log)

	// signal.NotifyContext cancels ctx on SIGINT/SIGTERM, which drives the
	// graceful shutdown inside Server.Run and stops the background goroutines.
	ctx, stop, stopSignals := daemonShutdownContext()
	defer stopSignals()
	defer stop()
	var usage *usageTelemetryFlusher
	if remoteTelemetryActive && telemetryIdentity != nil {
		usage = startUsageTelemetry(ctx, store, telemetrySink, telemetryIdentity, installMilestones(cfg), log)
		defer func() {
			flushCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			usage.flush(flushCtx, false)
		}()
	}
	startGitHubLoginResolver(ctx, cfg, telemetryIdentity, log)
	startHelperErrorDrain(ctx, cfg.DataDir, telemetryPolicy)
	cdcPipe, err := startCDC(ctx, store, log)
	if err != nil {
		return err
	}

	// Terminal streaming: the selected platform runtime supplies the
	// attach Stream and liveness; the CDC broadcaster feeds the session-state channel. The manager
	// is handed to httpd, which mounts it at /mux. Raw PTY bytes never flow
	// through the CDC change_log -- only session-state events do.
	runtimeAdapter := runtimeselect.New(cfg.RunFilePath)
	runtimeselect.StopTmuxPanes(ctx, cfg.DataDir, log)
	managedPreview := previewserver.New(log, cfg.DataDir)
	termMgr := terminal.NewManager(runtimeAdapter, cdcPipe.Broadcaster, log)
	// Agents split the desktop window's panes through this relay; the window
	// links to it over the terminal mux (ch "panes").
	paneBroker := panes.NewBroker()
	termMgr.SetPanes(paneSource{paneBroker})
	defer termMgr.Close()

	// The agent messenger sends validated user input to the session's live
	// runtime pane. Keep this path small until durable inbox semantics are needed.
	// Built before the Lifecycle Manager so the LCM can use it for SCM-driven
	// agent nudges (CI failure, review feedback, merge conflict).
	lifecycleMessenger := newModeAwareMessenger()
	notificationHub := notify.NewHub()
	notificationBarrier := &sync.Mutex{}
	notifier := notificationsvc.New(notificationsvc.Deps{
		Store: store, Publisher: notificationHub, Barrier: notificationBarrier, Logger: log,
	})
	cohort, hasCohort := telemetryadapter.ReadExperimentCohort(cfg.DataDir)
	notificationTelemetry := notifytelemetry.New(telemetrySink, cohort, hasCohort)
	desktopAttention := attention.NewTracker()
	notificationWriter := notify.New(notify.Deps{Store: store, Publisher: notificationHub, Barrier: notificationBarrier, Telemetry: notificationTelemetry, Owner: func(ctx context.Context, id domain.SessionID) (domain.SessionID, string) {
		rec, ok, err := store.GetSession(ctx, id)
		for err == nil && ok && rec.Kind == domain.KindSubagent && rec.ParentSessionID != "" {
			id = rec.ParentSessionID
			rec, ok, err = store.GetSession(ctx, id)
		}
		return id, rec.DisplayName
	}, Hidden: routineWorkerSession(store)})
	// Resolution transitions that happened while the daemon was down never
	// reached lifecycle, so re-check open notifications against the durable
	// session/PR facts before serving. Best-effort: a failure here only leaves
	// stale rows in the unresolved list, never blocks startup.
	if err := notificationWriter.Reconcile(ctx); err != nil {
		log.Warn("notification resolution reconcile failed", "err", err)
	}

	// Bring up the Lifecycle Manager and the reaper first: it makes the session
	// lifecycle write path live (reducer write -> store -> DB trigger ->
	// change_log -> poller -> broadcaster) and gives startSession the shared LCM.
	// The agent resolver is built before the LCM so lifecycle can consume the
	// adapter-declared active-turn steering capability; startSession reuses it.
	defaultAgent := cfg.Agent
	if defaultAgent == "" {
		defaultAgent = config.DefaultAgent
	}
	agents, err := buildAgentResolver(defaultAgent, log)
	if err != nil {
		stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return errors.Errorf("wire agent resolver: %w", err)
	}
	messenger := newSessionMessenger(store, runtimeAdapter, log, agents)

	// Stable, machine-bound host identity, served by the unauthenticated
	// GET /api/v1/identity probe. A failure here is not fatal: the probe then
	// answers 501 and the phone falls back to pairing without identity
	// verification, which is how it behaved before the probe existed.
	hostIdentity, identityErr := mobilebridge.EnsureLocalIdentity(cfg.DataDir)
	if identityErr != nil {
		log.Warn("could not establish host identity; /api/v1/identity will report unimplemented", "error", identityErr)
	}

	webhooks := webhook.NewDispatcher(cfg.DataDir, hostIdentity.HostID, log)
	webhooks.Off = cfg.LocalOnly
	webhooks.SetOwners(func(ctx context.Context, id string) (string, string) {
		rec, ok, err := store.GetSession(ctx, domain.SessionID(id))
		if err != nil || !ok {
			return "", ""
		}
		if rec.Kind == domain.KindSubagent {
			return rec.OwnerID, string(rec.ParentSessionID)
		}
		return rec.OwnerID, ""
	})
	hostClient := newHostClient()
	webhooks.SetBotActive(func(ctx context.Context, keyID string) bool {
		return botKeyActive(ctx, hostClient, cfg.CloudControlPlaneURL, hostIdentity.HostID, keyID, mobilebridge.Path(cfg.DataDir))
	})
	notificationWriter.OnRepeatedQuestion(webhooks.QuestionRepeated)
	webhookEvents, stopWebhookEvents := notificationHub.Subscribe("")
	lcStack := startLifecycle(ctx, cfg.DataDir, store, runtimeAdapter, lifecycleMessenger, notificationWriter, webhooks, telemetrySink, agents, log, cdcPipe.sessionChanges())
	steps.done(stepLifecycleSetup)
	// ao.sessions.ended joins the usage summaries through the same grouping IDs,
	// which are scoped to the install and only minted while export is on.
	lcStack.LCM.DeliveryTelemetry().SetInstallID(func() string {
		if telemetryIdentity == nil || telemetryIdentity.OptedOut() || telemetryIdentity.ExportSuppressed() {
			return ""
		}
		return telemetryIdentity.Snapshot().InstallID
	})

	// Wire the controller-facing session service over the same store + LCM, the
	// selected runtime, routed git/scratch workspaces, the per-session agent
	// resolver (AO_AGENT validated here for compatibility), and the agent
	// messenger, then mount it on the API.
	var agentSvc *agentsvc.Service
	var agentAccountSvc *agentaccounts.Service
	chatDrivers := chatdriverregistry.Build(log, func() {
		if agentSvc == nil {
			return
		}
		agentSvc.InvalidateAgentAuthentication(string(domain.HarnessClaudeCode))
		agentSvc.RecheckAgent(string(domain.HarnessClaudeCode))
	})

	// Daemon-owned preferences. The store's type is field-compatible with the
	// service's, adapted here so neither package imports the other. Offering
	// gates ride along: they are boot-time config, not stored preferences.
	accountHandoffChanged := make(chan struct{}, 1)
	settingsSvc := settingssvc.New(
		settingsStore{store: store, accountHandoffChanged: accountHandoffChanged},
		chatDrivers,
		settingssvc.OfferingFromConfig(cfg),
		func() time.Time { return time.Now().UTC() },
	)

	// Chat service. The driver registry is the capability gate: a harness with no
	// registered driver cannot start in chat mode, so an unsupported request fails
	// loudly instead of silently becoming a TUI session.
	var sessMgr sessionLifecycle
	// The session's own account (a saved one, or this computer's login) is read
	// again off the chat path; the CLI probe can take seconds.
	recheckSessionAccount := func(sessionID domain.SessionID, harness domain.AgentHarness) {
		if accounts := agentAccountSvc; accounts != nil {
			go func() {
				defer sentryobs.RecoverBackground()
				accounts.RecheckSessionAccount(ctx, sessionID, harness)
			}()
		}
	}
	// The review and chat services and the hook route start before the SCM
	// observer they ask for early refreshes, so they hold a late-bound handle.
	reviewRefresher := &scmReviewRefresher{}
	var cancelBrowserSession atomic.Pointer[browsersvc.Service]
	createdPRs := &createdPRClaimer{}
	orchestratorAlerts := orchestratorNotifications{store: store, settings: settingsSvc}
	notificationWriter.SetOrchestratorWaiting(orchestratorAlerts.waiting)
	chatSvc := chatsvc.New(chatsvc.Options{
		PRChanged: reviewRefresher.RequestSessionRefresh,
		PRCreated: createdPRs.ClaimCreatedPRs,
		OnInterrupt: func(sessionID domain.SessionID) {
			if svc := cancelBrowserSession.Load(); svc != nil {
				svc.CancelSession(sessionID)
			}
		},
		Notify:              notificationWriter.Notify,
		ResolveNotification: notificationWriter.Resolve,
		RepliesNotify:       settingsSvc.NotificationsRevampEnabled,
		V2Orchestrator:      orchestratorAlerts.v2,
		TurnsDispatched:     lcStack.LCM.ChatTurnsDispatched,
		Store:               store,
		Sessions:            store,
		Reviews:             store,
		Renders:             attachmentstore.New(cfg.DataDir),
		DataDir:             cfg.DataDir,
		SkillSharingEnabled: settingsSvc.SkillSharingEnabled,
		ReconcileOutputType: lcStack.LCM.ReconcileSessionOutputType,
		HibernationEnabled:  settingsSvc.ChatHibernationEnabled,
		// V2 orchestrators run with permissions bypassed and offer no mode picker.
		OrchestratorPermissionsFixed: func(ctx context.Context) (bool, error) {
			mode, err := settingsSvc.LoadOrchestratorMode(ctx)
			return mode == domain.OrchestratorModeV2, err
		},
		VersionRefresh: func() (time.Duration, bool) {
			return cfg.VersionRefreshIdle, cfg.VersionRefresh && settingsSvc.VersionRefreshEnabled(ctx)
		},
		SideCleanupStartDelay: 22 * time.Second,
		AppRunID:              cfg.AppRunID,
		StopProviderHost: func(ctx context.Context, id domain.SessionID) error {
			return persistenthost.Shutdown(ctx, cfg.DataDir, string(id))
		},
		// Adapts the store's own snapshot type, so the chat service never has to
		// import the storage layer.
		Reader: chatsvc.SnapshotReaderFunc(func(ctx context.Context, conversationID string) (chatsvc.ConversationRows, error) {
			rows, err := store.LoadConversationSnapshot(ctx, conversationID)
			if err != nil {
				return chatsvc.ConversationRows{}, err
			}
			return chatsvc.ConversationRows{
				Conversation:                     rows.Conversation,
				ActiveBranch:                     rows.ActiveBranch,
				EditFloorSequence:                rows.EditFloorSequence,
				NativeForkAvailableAfterSequence: rows.NativeForkAvailableAfterSequence,
				Turns:                            rows.Turns,
				Messages:                         rows.Messages,
				Activities:                       rows.Activities,
				BranchPoints:                     rows.BranchPoints,
				BranchedFromEarlierMessage:       rows.BranchedFromEarlierMessage,
				BatchedDeliveries:                rows.BatchedDeliveries,
			}, nil
		}),
		PageReader: chatsvc.SnapshotPageReaderFunc(func(ctx context.Context, conversationID string, beforeSequence, afterSequence, limit int64) (chatsvc.ConversationRows, error) {
			rows, err := store.LoadConversationSnapshotRange(ctx, conversationID, beforeSequence, afterSequence, limit)
			if err != nil {
				return chatsvc.ConversationRows{}, err
			}
			return chatsvc.ConversationRows{
				Conversation:                     rows.Conversation,
				ActiveBranch:                     rows.ActiveBranch,
				EditFloorSequence:                rows.EditFloorSequence,
				NativeForkAvailableAfterSequence: rows.NativeForkAvailableAfterSequence,
				Turns:                            rows.Turns,
				Messages:                         rows.Messages,
				Activities:                       rows.Activities,
				BranchPoints:                     rows.BranchPoints,
				BranchedFromEarlierMessage:       rows.BranchedFromEarlierMessage,
				BatchedDeliveries:                rows.BatchedDeliveries,
				OldestSequence:                   rows.OldestSequence,
				HasMoreBefore:                    rows.HasMoreBefore,
				AfterSequence:                    rows.AfterSequence,
				OpenQuestions:                    rows.OpenQuestions,
			}, nil
		}),
		Drivers: chatDrivers,
		// The LCM satisfies ActivityRecorder directly: a chat turn is a pure
		// lifecycle reduction, same as a hook signal from a terminal session.
		Activity: lcStack.LCM,
		Log:      log,
		NewID:    uuid.NewString,
		OnAccountChanged: func(sessionID domain.SessionID, generation string, harness domain.AgentHarness) {
			recheckSessionAccount(sessionID, harness)
			if harness != domain.HarnessCodex || agentSvc == nil || agentSvc.CodexAccountSwitchInProgress() {
				return
			}
			rec, ok, readErr := store.GetSession(ctx, sessionID)
			if readErr == nil && ok && rec.Harness == domain.HarnessCodex && rec.Metadata.ControllerGeneration == generation {
				agentSvc.InvalidateCodexAccountAuthentication()
			}
		},
		RecheckAccount: recheckSessionAccount,
		OnCodexCapacityChanged: func(sessionID domain.SessionID, generation string, observation ports.CodexCapacityObservation) {
			if agentSvc == nil || agentSvc.CodexAccountSwitchInProgress() {
				return
			}
			rec, ok, readErr := store.GetSession(ctx, sessionID)
			if readErr != nil || !ok || rec.Harness != domain.HarnessCodex || rec.Metadata.ControllerGeneration != generation {
				return
			}
			agentSvc.ObserveActiveCodexAccountCapacity(observation)
		},
		// Sync ChatUI's model choice, including clearing its override, before a
		// later TUI rebuild reads the session metadata.
		OnModelChanged: func(sessionID domain.SessionID, model string) {
			if sessMgr == nil {
				return
			}
			if err := sessMgr.PersistChatModel(ctx, sessionID, model); err != nil {
				log.Warn("persist ChatUI model on session failed; a TUI rebuild may resume with a different model",
					"sessionID", sessionID, "model", model, "error", err)
			}
		},
		OnEffortChanged: func(sessionID domain.SessionID, effort string) {
			if sessMgr == nil {
				return
			}
			if err := sessMgr.PersistChatEffort(ctx, sessionID, effort); err != nil {
				log.Warn("persist ChatUI effort on session failed; session selection may be stale",
					"sessionID", sessionID, "effort", effort, "error", err)
			}
		},
	})
	chatSvc.SetRenderCheck(renderViaDesktop(browserBroker, "__render-check"))
	chatSvc.SetRenderMeasure(renderViaDesktop(browserBroker, "__render-measure"))
	chatSvc.SetUrgentWriteNotifier(cdcPipe.NotifyUrgentWrite)
	// A PR nudge queued behind a long turn is checked against the stored PR
	// facts again right before it is delivered, so a resolved thread or a
	// merged/closed PR does not reach the agent as stale feedback (#9596).
	// A dropped nudge never reached the agent, so its dedup is re-armed.
	chatSvc.SetQueuedDeliveryCheck(lcStack.LCM.QueuedNudgeStale, lcStack.LCM.QueuedNudgeDropped)
	chatSvc.SetCISteerTurnEndedHook(lcStack.LCM.VerifySteeredCI)

	if err := chatSvc.InitializeSideChats(ctx); err != nil {
		log.Warn("side chat initialization failed", "error", err)
	}
	codexModelPlugin := codexagent.New()
	codexModelDriver := codexappserver.New(codexModelPlugin, log)
	modelDiscoverer := modelcatalog.Discoverer{
		CodexModels: func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatModel, error) {
			return codexModelDriver.DiscoverModels(listCtx, request.WorkingDir, request.Env)
		},
		ACPModelEffortProbes: map[string]modelcatalog.ACPModelEffortProbeFunc{
			"opencode": func(probeCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return opencodeacp.ProbeModelConfigOptions(probeCtx, request, log)
			},
			"opencode-v2": func(probeCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return opencodev2acp.ProbeModelConfigOptions(probeCtx, request, log)
			},
		},
		ACPOptions: map[string]modelcatalog.ACPOptionListFunc{
			"opencode": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return opencodeacp.DiscoverConfigOptions(listCtx, request, log)
			},
			"opencode-v2": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return opencodev2acp.DiscoverConfigOptions(listCtx, request, log)
			},
			"cline": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"--acp"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			"deepseek-harness": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"--profile", "acp"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			"docker-agent": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return dockeragentacp.DiscoverConfigOptions(listCtx, request.Binary, cfg.DataDir, request.Env, log)
			},
			"devin": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"acp"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			// `muse acp` lists the account's models in session/new. Muse would
			// save that probe in the user's history and cannot delete it, so the
			// probe runs with memory-only sessions.
			"muse": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"acp", "--no-session-log"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			"hermes": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptionsForHarness(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"acp"},
					Env:     request.Env,
				}, request.WorkingDir, domain.HarnessHermes, log)
			},
		},
		// Claude's model IDs are provider-specific — first-party aliases,
		// Bedrock ARNs-in-miniature, Vertex @-versions — so the list has to come
		// from whichever provider is configured. On failure, the service retains
		// the matching persisted catalog instead of inventing model aliases.
		ClaudeModels: func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
			return claudecodeagent.ProviderModels(listCtx, request.Binary, request.WorkingDir, request.Env)
		},
		ClaudeFingerprint: func(fingerprintCtx context.Context, request ports.AgentModelDiscoveryRequest) string {
			return claudecodeagent.ProviderCatalogFingerprint(fingerprintCtx, request.Binary, request.WorkingDir, request.Env)
		},
		ClaudeCurrentLogin: func(loginCtx context.Context, request ports.AgentModelDiscoveryRequest) (string, bool) {
			return claudecodeagent.CurrentStoredLogin(loginCtx, request.WorkingDir, request.Env)
		},
	}
	// Build the multi-tracker dispatching to both GitHub and GitLab once,
	// shared between the session service and the intake observer below.
	// Env-configured tokens are validated eagerly here; CLI credential probing
	// (`gh auth token`) stays lazy inside the multi-tracker so boot is not
	// blocked. May be nil (no usable credentials) — the session service's
	// nil-guard and the intake resolver's backoff both tolerate that
	// (issue #2685).
	tracker := newMultiTracker(cfg.GitLab, log)
	codexPlugin := codexagent.New()
	codexHome, err := codexPlugin.NativeSessionConfigDir(ctx, nil)
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return errors.Errorf("resolve device-global Codex home: %w", err)
	}
	codexOperationGate := codexops.NewGate()
	agentDeps := agentsvc.Deps{
		DataDir: cfg.DataDir,
		Cache:   store, Discoverer: modelDiscoverer, Sessions: store, Context: ports.WithAgentAuthDataDir(ctx, cfg.DataDir), Logger: log,
		ModelDiscoveryDir:      filepath.Join(cfg.DataDir, "model-discovery"),
		CodexAccountRoot:       filepath.Join(cfg.StateDir, "harnesses", "codex", "accounts"),
		CodexPendingRoot:       filepath.Join(cfg.StateDir, "harnesses", "codex", "pending-accounts"),
		CodexSwitchStagingRoot: filepath.Join(cfg.StateDir, "harnesses", "codex", "switch-staging"),
		CodexGlobalHome:        codexHome,
		CodexAccountSwitches:   store,
		CodexAccounts: codexappserver.NewAccountFactoryWithResolver(func(resolveCtx context.Context) (string, error) {
			return codexagent.New().ResolveBinary(resolveCtx)
		}, agentaccount.CodexSQLiteHome(codexHome), log),
		CodexOperationGate: codexOperationGate,
		ModelGate:          claudeModelGate,
	}
	// Minimum Claude Code versions the API has reported per model persist
	// across restarts so a model stays marked unavailable until the CLI updates.
	claudecodeagent.ConfigureModelVersionRequirements(
		filepath.Join(cfg.StateDir, "harnesses", "claude-code", "model-versions.json"))
	codexagent.ConfigureUnavailableModels(
		filepath.Join(cfg.StateDir, "harnesses", "codex", "unavailable-models.json"))
	agentSvc = agentsvc.NewWithDeps(agentDeps)

	persistentHostsReconciled := make(chan struct{})
	reviewerChatsRecovered := make(chan struct{})
	reviewers, err := reviewer.NewResolver()
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return errors.Errorf("reviewer resolver: %w", err)
	}
	steps.done(stepChatSetup)
	sessionSvc, reviewSvc, wiredSessMgr, err := startSession(ctx, cfg, runtimeAdapter, store, lcStack.LCM, lcStack.ArtifactVersions, messenger, telemetrySink, notificationWriter, agents, agentSvc, managedPreview, browserLifecycle, browserAuthority, chatLauncher{svc: chatSvc, persistentHostReconcileDone: persistentHostsReconciled}, reviewerChatsRecovered, settingsSvc, tracker, codexOperationGate, reviewers, reviewRefresher, log)
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return errors.Errorf("wire session service: %w", err)
	}
	createdPRs.Bind(sessionSvc)
	// Before anything marks agents exited: a crash writes no quit markers, so
	// the sessions it cut off mid-turn and the orchestrators it stopped are
	// read from what the last run recorded.
	if err := wiredSessMgr.NoteInterruptedWork(ctx); err != nil {
		log.Warn("recording the work the last run left could not finish", "err", err)
	}
	lcStack.StartActivityObserver(wiredSessMgr.SessionRuntimeEnv)
	// The runtime reaper also observes reviewers serving an in-progress review
	// run; the review engine reduces each pass into run transitions. Its first
	// pass (ReconcileRuntime, after Chat reviewer recovery) settles runs a
	// previous daemon left in progress.
	lcStack.runtimeReaper.BindReviewers(reviewSvc.ReviewerObserver())
	sessionSvc.SetOrchestratorMode(settingsSvc.OrchestratorMode)
	sessionSvc.SetMoveNoter(chatSvc)
	if usage != nil {
		sessionSvc.SetUsageArchiveFlush(func(context.Context) { usage.requestArchiveFlush() })
	}
	sessionSvc.SetChatProviderPreserver(chatSvc.PreservesProviderOnRestart)
	sessionSvc.SetRemoteHandoffNote(func(ctx context.Context, rec domain.SessionRecord, source string) (string, error) {
		return chatSvc.MoveNote(ctx, rec, source, "", false, 0)
	})
	// Deferred after the sink's Close was registered, so the shutdown rollup is
	// queued before the exporter drains.
	sessionStates := startSessionStateTelemetry(ctx, store, telemetrySink, telemetryIdentity, sessionSvc, remoteTelemetryActive, log)
	defer flushSessionStatesOnShutdown(sessionStates)
	memoryReader := usagesvc.NewMemoryReader(usagesvc.MemoryReaderDeps{
		Store: store, Runtime: runtimeAdapter, Reviewers: store, CacheTTL: 2 * time.Second,
		ChatHostPID: func(id domain.SessionID) (int, bool) {
			return persistenthost.HostPID(cfg.DataDir, string(id))
		},
		// The desktop shell spawns an app-owned daemon, so its parent is
		// the Electron main process and that tree is the rest of AO. Once
		// Electron dies the daemon is reparented to init, whose tree is the
		// whole host, so PID 1 is never a root.
		AppRootPIDs: func() []int {
			roots := []int{os.Getpid()}
			if p := os.Getppid(); p > 1 && os.Getenv("AO_OWNER") == "app" {
				roots = append(roots, p)
			}
			return roots
		},
	})
	sessMgr = wiredSessMgr
	if switcher, ok := wiredSessMgr.(chatsvc.TerminalProviderSwitcher); ok {
		chatSvc.SetTerminalProviderSwitcher(switcher)
	}
	if augmenter, ok := wiredSessMgr.(chatsvc.TargetEnvPreparer); ok {
		chatSvc.SetTargetEnvPreparer(augmenter)
	}
	if recorder, ok := wiredSessMgr.(chatsvc.AgentChoiceRecorder); ok {
		chatSvc.SetAgentChoiceRecorder(recorder)
	}
	if agentSvc != nil {
		chatSvc.SetAgentReadiness(agentSvc)
	}
	agentAccountSvc = newAgentAccounts(cfg, store, codexHome, agentDeps.CodexAccounts, log)
	agentAccountSvc.SetLimitLog(store)
	go agentAccountSvc.KeepReadingLimits(ctx, time.Minute)
	// The mode-aware messenger, so a Chat original is told as a chat message.
	sessionForkSvc := wireSessionFork(cfg.DataDir, store, sessionSvc, wiredSessMgr, chatSvc, chatDrivers, agentAccountSvc, lcStack.ArtifactVersions, lifecycleMessenger, log)
	chatSvc.SetUsageLimitAccounts(agentAccountSvc)
	chatSvc.SetAccountBinder(agentAccountSvc)
	chatSvc.SetTelemetryObserver(&chatLimitTelemetry{
		sink: telemetrySink, sessions: store, grouping: lcStack.LCM.DeliveryTelemetry(),
		readiness: agentSvc, accounts: agentAccountSvc, log: log, now: time.Now,
	})
	if mover, ok := wiredSessMgr.(chatsvc.AccountHandoffMover); ok {
		chatSvc.SetAccountHandoff(settingsSvc.AccountHandoffEnabled, agentAccountSvc, mover)
	}
	if wired, ok := sessMgr.(interface {
		SetAgentAccounts(ports.AgentAccountLaunchEnv)
	}); ok {
		wired.SetAgentAccounts(agentAccountSvc)
	}
	if stopper, ok := sessMgr.(interface {
		ExitAgentsOnAccount(context.Context, string) error
	}); ok {
		agentAccountSvc.SetAgentStopper(stopper.ExitAgentsOnAccount)
	}
	sessionSvc.SetComputerLoginCheck(agentAccountSvc.RunsOnComputerLogin)
	sessionSvc.SetUsageLimitAdvisor(agentAccountSvc)
	// A chat refused its credentials keeps asking for a sign-in until a reading
	// of its own account finds the login working again, however it came back.
	agentAccountSvc.SetLoginConfirmed(func(account domain.AgentAccount, at time.Time) {
		go func() {
			defer sentryobs.RecoverBackground()
			waiting, err := store.ConversationsAwaitingLogin(ctx)
			if err != nil {
				log.Warn("list chats awaiting sign-in", "error", err)
				return
			}
			for _, conversation := range waiting {
				id, err := agentAccountSvc.SessionAccountID(ctx, conversation.SessionID, conversation.Harness)
				if err != nil || id != account.ID {
					continue
				}
				if _, err := store.ConfirmConversationLogin(ctx, conversation.ConversationID, at, time.Now().UTC()); err != nil {
					log.Warn("clear chat sign-in demand", "conversation", conversation.ConversationID, "error", err)
				}
			}
		}()
	})
	if agentSvc != nil {
		agentSvc.SetSavedDefaultSignIn(agentAccountSvc.DefaultSignIn)
		agentSvc.SetSavedDefaultLaunchEnv(agentAccountSvc.DefaultLaunchEnv)
		agentSvc.SetSavedDefaultUnusable(agentAccountSvc.DefaultKnownUnusable)
		agentAccountSvc.SetDefaultChanged(func(p domain.AgentAccountProvider) {
			if harness, ok := domain.AgentHarnessFor(p); ok {
				agentSvc.InvalidateAgentAuthentication(string(harness))
			}
		})
		agentSvc.WarmModelCatalogs(ctx)
	}
	if runner, ok := sessMgr.(interface {
		RunBackgroundTask(context.Context, domain.SessionID, string, string) (string, error)
	}); ok {
		chatSvc.SetPromptSuggestionRunner(func(requestCtx context.Context, id domain.SessionID, _, systemPrompt, prompt string) (string, error) {
			taskCtx, cancel := context.WithCancel(requestCtx)
			stopOnShutdown := context.AfterFunc(ctx, cancel)
			defer stopOnShutdown()
			defer cancel()
			return runner.RunBackgroundTask(taskCtx, id, systemPrompt, prompt)
		})
	}
	if fenced, ok := sessMgr.(interface{ SetPersistentHostReconcileDone(<-chan struct{}) }); ok {
		fenced.SetPersistentHostReconcileDone(persistentHostsReconciled)
	}
	if wake, ok := sessMgr.(interface {
		WakeHibernatedChat(context.Context, domain.SessionID) error
	}); ok {
		chatSvc.SetWakeCallback(func(requestCtx context.Context, id domain.SessionID) error {
			wakeCtx, cancel := context.WithCancel(requestCtx)
			stopOnShutdown := context.AfterFunc(ctx, cancel)
			defer stopOnShutdown()
			defer cancel()
			return wake.WakeHibernatedChat(wakeCtx, id)
		})
	}
	if check, ok := sessMgr.(interface {
		ImportedChatWrittenElsewhere(context.Context, domain.SessionRecord, time.Time) (bool, bool)
	}); ok {
		chatSvc.SetOtherWriterCheck(check.ImportedChatWrittenElsewhere)
	}
	if resume, ok := sessMgr.(interface {
		ResumeAgentWithMode(context.Context, domain.SessionID) (sessionmanager.RestoreResult, error)
	}); ok {
		join, joins := sessMgr.(interface {
			WakeHibernatedChat(context.Context, domain.SessionID) error
		})
		chatSvc.SetResumeAgentCallback(func(ctx context.Context, id domain.SessionID) error {
			if joins {
				// Waits for a resume the user already started (Resume clicked while
				// the switch runs) and resumes only if that left no controller, so
				// the two never refuse each other as "already in progress".
				return join.WakeHibernatedChat(ctx, id)
			}
			_, err := resume.ResumeAgentWithMode(ctx, id)
			return err
		})
	}
	if cold, ok := sessMgr.(interface {
		LaunchColdChatSwitch(context.Context, domain.SessionID, domain.AgentHarness, func(context.Context, sessionmanager.ChatStart) error) error
	}); ok {
		chatSvc.SetColdSwitchLauncher(func(ctx context.Context, id domain.SessionID, target domain.AgentHarness, start func(context.Context, chatsvc.StartConfig) error) error {
			return cold.LaunchColdChatSwitch(ctx, id, target, start)
		})
	}
	if tunable, ok := sessMgr.(interface {
		SetModelCatalog(interface {
			Models(context.Context, string, string, bool) (ports.AgentModelCatalog, error)
		})
	}); ok {
		tunable.SetModelCatalog(agentSvc)
	}

	// servers isn't clobbered. See preview_wiring.go (issue #4500).
	wireManagedPreviewExit(managedPreview, sessionSvc, log)
	sessMgr.SetTerminalInputGate(termMgr)
	sessionImportSvc := sessionimport.New(store, cfg.DataDir, chatDrivers.SupportsChat)
	sessionImportSvc.SetImportVersionCheck(func(ctx context.Context, harness domain.AgentHarness) error {
		agent, ok := agents.Agent(harness)
		if !ok {
			return nil
		}
		if checker, ok := agent.(ports.AgentImportVersionChecker); ok {
			return checker.CheckImportVersion(ctx)
		}
		return nil
	})
	sessMgr.SetImportArchiveRefresher(sessionImportSvc)
	// The Orchestrator attribution beta credits Orchestrator on new sessions'
	// commits and PRs. Wired before tracker intake starts, so a session its
	// first poll spawns already sees the setting.
	sessMgr.SetCommitAttributionEnabled(settingsSvc.CommitAttributionEnabled)
	sessMgr.SetMoreArtifactsEnabled(settingsSvc.MoreArtifactsEnabled)
	sessMgr.SetSkillSharingEnabled(settingsSvc.SkillSharingEnabled)
	scriptsAvailable := func() bool {
		status := browserBroker.Status()
		return !status.Connected || status.RunAvailable
	}
	sessMgr.SetBrowserScripts(settingsSvc.BrowserScriptsEnabled, scriptsAvailable)
	sessMgr.SetBackgroundCIEnabled(settingsSvc.BackgroundCIEnabled)
	slack := slackOffer{path: filepath.Join(cfg.DataDir, "slack-offered"), controlPlaneURL: cfg.CloudControlPlaneURL, changed: func() {
		go func() {
			defer sentryobs.RecoverBackground()
			if err := sessMgr.RefreshOrchestratorPromptsAfterStart(ctx); err != nil && ctx.Err() == nil {
				log.Warn("refresh orchestrator prompts after AO Cloud changed its Slack offer", "err", err)
			}
		}()
	}}
	sessMgr.SetSlackOffered(slack.offered)
	sessionSvc.SetBackgroundCIEnabled(settingsSvc.BackgroundCIEnabled)
	lcStack.LCM.SetBackgroundCIEnabled(settingsSvc.BackgroundCIEnabled)
	lcStack.LCM.SetPRRefresher(reviewRefresher.RequestReviewRefresh)
	// Claude in Chrome applies to every Claude Code launch; a change restarts
	// open Claude chats in the background.
	claudeInChromeEnabled := func(mode domain.ClaudeInChromeMode, env map[string]string, workDir string) bool {
		claudecodeagent.New().ApplyClaudeInChrome(env, mode)
		return claudecodeagent.ClaudeInChromeEnabled(env, workDir)
	}
	sessMgr.SetClaudeInChrome(settingsSvc.ClaudeInChromeMode, claudeInChromeEnabled)
	chromeStatus := claudeInChromeStatus{
		mode: settingsSvc.ClaudeInChromeMode, enabled: claudeInChromeEnabled,
		progress: sessMgr.ClaudeInChromeProgress, projects: store.ListProjects, signIn: claudeSignIn,
	}
	// Record the choice before any change can be saved, so the first change
	// is compared with it. Restarts wait for boot reconciliation.
	sessMgr.RefreshClaudeInChrome(ctx)
	claudeInChromeReady := make(chan struct{})
	settingsSvc.SetClaudeInChromeObserver(func() {
		go func() {
			select {
			case <-claudeInChromeReady:
				sessMgr.RefreshClaudeInChrome(ctx)
			case <-ctx.Done():
			}
		}()
	})
	lifecycleMessenger.Bind(sessionLifecycleMessenger{sessMgr})
	lcStack.LCM.SetCompletionTerminator(sessMgr)
	lcStack.LCM.SetArchiveOnMergeEnabled(settingsSvc.ArchiveOnMergeEnabled)
	archiveMergedWorkers := func() {
		sessions, err := store.ListLiveSessions(ctx)
		if err != nil {
			log.Warn("archive on merge: list sessions", "err", err)
			return
		}
		lcStack.LCM.ArchiveMergedWorkers(ctx, sessions)
	}
	settingsSvc.SetArchiveOnMergeObserver(func() { go archiveMergedWorkers() })
	// PR feedback goes to an agent per session: PRs checked within this window
	// go together, and Chat feedback parks in the queue for the user's message.
	lcStack.LCM.SetBatchWindow(2 * time.Second)
	lcStack.LCM.SetCISteerWindow(12 * time.Second)
	lcStack.LCM.SetChatQueue(chatSvc)
	chatSvc.SetDraftClearedHook(lcStack.LCM.KickFeedback)
	// Lifecycle reactions deliberately do not hold Session Manager's input
	// lease: they reach the agent through sessMgr.Send, which leases its own
	// pane writes. Holding it here deadlocked every reaction to a hibernated
	// Chat session, because waking it waits for admitted input to drain.
	lcStack.LCM.SetSessionOperationGate(sessMgr)
	termMgr.SetSessionInputLease(sessMgr)
	githubRepos := newGitHubRepoResolver(log)
	if githubRepos != nil {
		sessionSvc.SetGitHubRepositoryResolver(githubRepos)
	}
	projectSvc := projectsvc.NewWithDeps(projectsvc.Deps{Store: store, Sessions: sessionSvc, DefaultHarness: domain.AgentHarness(cfg.Agent), PreferredAgent: preferredProjectAgent(agentSvc), Telemetry: telemetrySink, Milestones: installMilestones(cfg), Logger: log, GitHubRepos: githubRepos, DataDir: cfg.DataDir, ProjectFiles: sessMgr, Greeter: sessionSvc, SupportsChat: chatDrivers.SupportsChat, OrchestratorMode: settingsSvc.LoadOrchestratorMode})
	chatSvc.SetObjectiveSuggestions(projectSvc)
	sessMgr.SetOwnedRootRepairer(projectSvc)
	// Neither project creation nor session start saves an uninstalled fallback:
	// when no launchable agent is found, empty roles stay empty so the next
	// start fills them once an agent is installed.
	sessionSvc.SetPreferredProjectAgent(preferredProjectAgent(agentSvc))
	sessionSvc.SetStandaloneDefaultAgent(func(ctx context.Context) domain.AgentHarness {
		return settingsSvc.StandaloneDefault(ctx).Agent
	})
	backgroundForgeCtx := forgecli.NewLookupCache(time.Now).WithContext(ctx)
	go projectSvc.WarmCanonicalRepos(backgroundForgeCtx)
	projectSvc.RemoveAbandonedClones(ctx)
	sessionSvc.SetProjectIntake(projectSvc)
	sessionSvc.SetMoveCloner(projectSvc)
	reportSessions, ok := sessMgr.(reportSemanticSession)
	if !ok {
		return errors.New("wire report delivery: session manager lacks semantic send support")
	}
	reportCoordinator := reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{
		Store:    store,
		Delivery: reportSemanticDelivery{chat: chatSvc, sessions: reportSessions, store: store},
		Held:     orchestratorevent.PausedCheck(store, settingsSvc.OrchestratorMode),
		ArtifactDir: func(id domain.SessionID) string {
			return sessionartifacts.Dir(cfg.DataDir, id)
		},
	})
	wakeFilter := orchestratorevent.NewFilter(store, reportCoordinator, nil)
	reportCoordinator.SetEventSource(wakeFilter)
	orchestratorEvents := orchestratorevent.New(orchestratorevent.Deps{
		Mode:     settingsSvc.OrchestratorMode,
		Sink:     wakeFilter.Handle,
		V1Report: func(context.Context, domain.ReportRecord) { reportCoordinator.Wake() },
		Logger:   log,
	})
	reportSvc := reportsvc.New(reportsvc.Deps{Store: store, Artifacts: chatSvc, OnCreated: orchestratorEvents.ReportCreated, Serialize: reportCoordinator.Exclusive, RoutineOutputs: sessionSvc, Mode: settingsSvc.OrchestratorMode,
		Orchestrated: func(ctx context.Context, projectID domain.ProjectID) bool {
			active := true
			orchestrators, err := sessionSvc.List(ctx, sessionsvc.ListFilter{ProjectID: projectID, Active: &active, OrchestratorOnly: true})
			return err == nil && len(orchestrators) > 0
		}})
	followUpSvc := orchestratorevent.NewFollowUps(store, settingsSvc.OrchestratorMode, func(ctx context.Context, id domain.SessionID, message string) error {
		return sessionSvc.Send(ctx, id, message, nil)
	}, nil)
	followUpSvc.SetSerialize(reportCoordinator.Exclusive)
	slackSendClient := newSlackSendClient()
	slackSendSvc := slacksend.New(slacksend.Deps{Session: store.GetSession, Mode: settingsSvc.OrchestratorMode, Record: chatSvc.RecordSlackSent, Needed: chatSvc.RecordSlackNeeded, Offered: slack.offered, Logger: log,
		Post: func(ctx context.Context, projectID domain.ProjectID, message domain.SlackSent) (string, error) {
			to, err := sendSlackMessage(ctx, slackSendClient, cfg.CloudControlPlaneURL, hostIdentity.HostID, mobilebridge.Path(cfg.DataDir), projectID, message)
			var refused *apierr.Error
			if errors.As(err, &refused) && refused.Code == "SLACK_UNAVAILABLE" {
				if err := slack.note(false); err != nil {
					log.Warn("remember that AO Cloud does not offer Slack", "err", err)
				}
			}
			return to, err
		}})
	chatSvc.SetReportCoordinator(reportCoordinator)
	reportDeliveryDone, unsubscribeReportActivity := startReportCoordinator(ctx, cdcPipe.Broadcaster, reportCoordinator)
	subagentSessions, ok := sessMgr.(subagentsvc.Sessions)
	if !ok {
		return errors.New("wire subagents: session manager cannot end them")
	}
	subagents := subagentsvc.New(subagentsvc.Deps{Store: store, Chat: chatSvc, Sessions: subagentSessions, Reports: reportSvc, Logger: log,
		Hidden: func(ctx context.Context, rec domain.SessionRecord) (bool, error) {
			for seen := map[domain.SessionID]bool{}; rec.Kind == domain.KindSubagent && rec.ParentSessionID != "" && !seen[rec.ID]; {
				seen[rec.ID] = true
				parent, ok, err := store.GetSession(ctx, rec.ParentSessionID)
				if err != nil || !ok {
					return false, err
				}
				rec = parent
			}
			if rec.Kind != domain.KindOrchestrator {
				return false, nil
			}
			mode, err := settingsSvc.LoadOrchestratorMode(ctx)
			return mode == domain.OrchestratorModeV2, err
		}})
	unsubscribeSubagents := cdcPipe.Broadcaster.Subscribe(subagents.Observe)
	subagentsDone := subagents.Start(ctx)
	healthLoop := orchestratorevent.NewHealthLoop(store, wakeFilter.Handle, settingsSvc.OrchestratorMode, nil, log)
	followUpSvc.OnCreated(healthLoop.Poke)
	healthLoop.SetRoutineWorkers(routineWorkers{sessions: sessionSvc})
	wakeOutcomes := orchestratorevent.NewOutcomes(orchestratorevent.OutcomeDeps{
		Store: store, Mode: settingsSvc.OrchestratorMode, Notify: notificationWriter.Notify,
		Record: chatSvc.RecordOrchestratorMessage, Attended: desktopAttention.Attended, Poke: healthLoop.Poke, Logger: log,
		Notifications: settingsSvc.OrchestratorNotifications,
		ArtifactDir:   func(id domain.SessionID) string { return sessionartifacts.Dir(cfg.DataDir, id) },
	})
	reportCoordinator.SetWakeComposer(wakeOutcomes)
	botMentions := botmention.New(botmention.Deps{Store: store, Chat: chatSvc, Mode: settingsSvc.OrchestratorMode, Logger: log})
	chatSvc.SetOrchestratorReply(wakeOutcomes.TurnReplied)
	botMentionsDone := botMentions.Start(ctx)
	healthLoop.SetDigestDelivery(wakeOutcomes.DeliverDigest)
	healthLoop.AddTickHook(wakeOutcomes)
	healthLoop.AddTickHook(orchestratorevent.NewObjectiveReviews(orchestratorevent.ObjectiveReviewDeps{Store: store, Send: sessionSvc.SendObjectiveReview, Sent: sessionSvc.ObjectiveReviewNote, AsksBetweenTurns: chatSvc.AsksBetweenTurns, Logger: log}))
	projectSvc.OnObjectiveChange(healthLoop.Poke)
	sessionSvc.OnObjectiveReviewReady(healthLoop.Poke)
	connectorSvc := connectors.New(cfg.DataDir, fmt.Sprintf("http://%s:%d", config.LoopbackHost, cfg.Port))
	needsYou := orchestratorevent.NewNeedsYou(store, settingsSvc.OrchestratorMode, nil)
	needsYou.SetConnectorRequests(connectorSvc.OpenProposals)
	chatSvc.SetOrchestratorUserMessage(joinUserMessageNotes(wakeOutcomes.UserMessage, botMentions.UserMessage, needsYou.UserMessage))
	workerQuestions := orchestratorevent.NewWorkerQuestions(orchestratorevent.WorkerQuestionDeps{
		Store: store, NeedsYou: needsYou, Report: reportSvc.FileForSubagent, Notify: notificationWriter.Notify, AskReport: chatSvc.AskReport, Poke: healthLoop.Poke,
	})
	notificationWriter.SetQuestionHeld(workerQuestions.Held)
	healthLoop.AddAnyModeTickHook(workerQuestions)
	unsubscribeQuestions := cdcPipe.Broadcaster.Subscribe(forwardWorkerQuestions(workerQuestions))
	lcStack.SetOrchestratorTurnEnded(func(rec domain.SessionRecord) {
		wakeOutcomes.TurnEnded(ctx, rec)
		healthLoop.Poke()
	})
	healthLoop.AddAnyModeTickHook(orchestratorevent.NewRetention(store, reportCoordinator.Exclusive, wakeOutcomes.OpenWakeReports, log))
	healthDone := healthLoop.Start(ctx)
	defer func() {
		unsubscribeReportActivity()
		unsubscribeSubagents()
		unsubscribeQuestions()
		stop()
		<-reportDeliveryDone
		<-subagentsDone
		<-botMentionsDone
		<-healthDone
	}()
	lcStack.trackerDone = startTrackerIntake(backgroundForgeCtx, cfg, store, sessionSvc, tracker, log)

	hostCommands := systemexec.New(cfg.DataDir)
	systemChecks := systemcheck.NewWithCommandRunner(agentSvc, hostCommands, hostCommands)
	privateNPMPrefixes := map[systeminstall.Target]string{}
	if prefix, err := opencode.V2NPMPrefix(); err == nil {
		privateNPMPrefixes[systeminstall.TargetOpencodeV2] = prefix
	}
	privateInstallerHomes := map[systeminstall.Target]string{}
	if home, err := opencode.V2InstallerHome(); err == nil {
		privateInstallerHomes[systeminstall.TargetOpencodeV2] = home
	}
	systemInstall := systeminstall.NewWithDeps(hostCommands, hostCommands, systeminstall.Deps{
		JobStore:                  store,
		Verifier:                  systeminstall.NewVerifier(agents, hostCommands),
		Sessions:                  store,
		Reviewers:                 store,
		ReviewerRuntime:           runtimeAdapter,
		DisableUpdateChecks:       !cfg.HarnessUpdateChecks,
		DisableUpdateWhileRunning: !cfg.UpdateWhileRunning,
		UpdateWhenIdle:            cfg.UpdateWhenIdle,
		ManagedRoot:               managedHarnessRoot(cfg),
		Releases:                  store,
		PrivateNPMPrefixes:        privateNPMPrefixes,
		PrivateInstallerHomes:     privateInstallerHomes,
	})
	steps.done(stepSessionSetup)
	if err := systemInstall.Recover(ctx); err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return errors.Errorf("recover harness install jobs: %w", err)
	}
	steps.done(stepInstallRecovery)
	sessMgr.SetHarnessUseGate(systemInstall)
	systemInstall.SetHarnessUpdateObserver(sessMgr)
	systemInstall.SetIdleUpdateCoordinator(sessMgr)
	// Harness resolvers prefer AO's managed launchers once an update created them.
	binaryutil.SetManagedBinDir(systemInstall.ManagedBinDir())
	binaryCaches := []harnessBinaryCache{
		resolverBinaryCache{agents: agents},
		chatDrivers,
		reviewers,
		pluginBinaryCache{harness: domain.HarnessCodex, plugin: codexModelPlugin},
	}
	systemInstall.SetBinaryInvalidator(func(target systeminstall.Target) {
		if harness, ok := installedAgentHarness(target); ok {
			invalidateHarnessBinary(agentSvc, harness, binaryCaches...)
		}
	})
	// Cua Driver installs to ~/.local/bin or %LOCALAPPDATA%, which a
	// desktop-launched daemon's PATH rarely includes.
	cuaDriver := cuadriver.New()
	systemInstall.SetSystemTargetResolver(systeminstall.TargetGH, hostCommands.GitHubCLI)
	systemInstall.SetSystemTargetResolver(systeminstall.TargetCuaDriver, cuaDriver.Locate)
	dictationService := dictation.New(cfg.DataDir)
	defer dictationService.Close()
	computerUse := computeruse.New(cuaDriver, cfg.DataDir)
	// Computer-use calls run only while "Let agents use this computer" is on,
	// and it turns on only with Cua Driver installed.
	computerUse.SetEnabled(settingsSvc.ComputerUseEnabled)
	settingsSvc.SetCuaDriverInstalled(computerUse.Installed)
	systemInstall.SetTelemetry(telemetrySink)
	sessMgr.SetVersionTelemetry(telemetrySink)
	// "Let agents use this computer" gives new chat sessions the computer-use
	// tools, and so does choosing another computer to run computer use on.
	sessMgr.SetComputerUseEnabled(func(ctx context.Context) bool {
		hostID, _ := computerUse.CurrentTarget(ctx)
		return settingsSvc.ComputerUseEnabled(ctx) || hostID != ""
	})
	sessMgr.SetComputerUseRemote(computerUse.CurrentTarget)
	sessMgr.SetOrchestratorMode(settingsSvc.LoadOrchestratorMode)
	settingsSvc.SetOrchestratorModeChanged(func(_ context.Context, mode domain.OrchestratorMode) {
		go func() {
			refreshCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
			defer cancel()
			if err := sessMgr.RefreshOrchestratorPrompts(refreshCtx, ""); err != nil {
				log.Warn("refresh orchestrator prompts after a mode switch", "err", err)
			}
			if mode == domain.OrchestratorModeV2 {
				sessionSvc.AskPendingFirstFocus(refreshCtx)
			}
		}()
	})
	sessMgr.SetComputerUseBinding(computerUse.BindSession)
	// A restored chat keeps the computer its history names.
	sessMgr.SetComputerUseSessionTarget(computerUse.SessionBinding)
	wireConnectors(connectorSvc, store, sessMgr)
	aoMCP := newAOMCPService(cfg, buildVersion, aoMCPDeps{
		getSession:   store.GetSession,
		sideByHostID: chatSvc.SideByHostID,
		scriptsOn:    settingsSvc.BrowserScriptsEnabled,
		backgroundCI: settingsSvc.BackgroundCIEnabled,
		v2: func(ctx context.Context) bool {
			return settingsSvc.OrchestratorMode(ctx).WithDefault() == domain.OrchestratorModeV2
		},
	})
	sessMgr.SetAOMCP(func(sessionID, computerUseTarget string) (ports.ChatMCPServerConfig, bool) {
		return aoMCPServerConfig(aoMCP.ForSessionWithComputerUse(sessionID, computerUseTarget))
	})
	chatSvc.SetAOMCP(func(hostID, computerUseTarget string) (ports.ChatMCPServerConfig, bool) {
		return aoMCPServerConfig(aoMCP.ForSideWithComputerUse(hostID, computerUseTarget))
	})
	chatSvc.SetMCPServerOrigins(func(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness, workspace, repoPath string) map[string]string {
		var env map[string]string
		if agentAccountSvc != nil {
			env, _ = agentAccountSvc.SessionLaunchEnv(ctx, sessionID, harness)
		}
		return connectors.NativeOrigins(ctx, harness, workspace, repoPath, env)
	})
	sessMgr.SetVersionRefreshPolicy(func() sessionmanager.VersionRefreshPolicy {
		return versionRefreshPolicy(ctx, cfg, settingsSvc)
	})
	chatSvc.SetVersionSwitchObserver(sessMgr.ObserveChatVersionSwitch)
	systemInstall.SetOnSucceeded(func(target systeminstall.Target) {
		if target == systeminstall.TargetCuaDriver {
			computerUse.InvalidateProbeCache()
			return
		}
		harness, ok := installedAgentHarness(target)
		if !ok {
			return
		}
		invalidateHarnessBinary(agentSvc, harness, binaryCaches...)
		agentSvc.RecheckAgent(harness)
	})

	// Connect Mobile: the bridge service needs the LAN listener, but the LAN
	// listener needs the built router's handler, which only exists once srv is
	// constructed — and srv's router mounts the mobile controller, which needs
	// the bridge service. Break the cycle with late binding: build bs with LAN
	// left nil, hand its controller into NewWithDeps, then once srv exists,
	// build the LAN listener over srv.Handler() and assign it onto bs.LAN.
	// Shared by the bridge service and the LAN listener. A damaged registry starts empty.
	accessDevices, accessErr := mobilebridge.LoadAccessDevices(mobilebridge.AccessDevicesPath(cfg.DataDir))
	if accessErr != nil {
		log.Warn("load access device registry failed; paired devices must pair again", "err", accessErr)
	}
	agentTokens, agentTokensErr := access.LoadRegistry(access.TokensPath(cfg.DataDir))
	if agentTokensErr != nil {
		log.Warn("load agent token registry failed", "err", agentTokensErr)
	}
	pairingCodes := mobilebridge.NewPairingCodes(nil)
	bs := &controllers.BridgeService{
		ConfigPath:  mobilebridge.Path(cfg.DataDir),
		DefaultPort: mobilebridge.DefaultPort,
		Devices:     accessDevices,
		Codes:       pairingCodes,
		LocalOnly:   cfg.LocalOnly,
	}
	// HostID is assigned below, once the identity file has been read.
	mc := &controllers.MobileController{Bridge: bs}
	// Session search: a local, read-only index over past sessions. It starts
	// its own bounded backfill and sweep, so a slow transcript read can never
	// delay the daemon's first response.
	sessionSearchSvc := startSessionSearch(ctx, store, cfg.StateDir, log)
	browserService := browsersvc.New(sessionSvc, browserBroker, browserAuthority)
	browserService.UseLender(lender)
	browserService.UseScriptsSetting(settingsSvc.BrowserScriptsEnabled)
	computerUse.UseLender(lender)
	computerUse.SetHostID(hostIdentity.HostID)
	go computerUse.RefreshRemoteTarget(ctx)
	if cfg.AgentBrowserURL != "" {
		browserService.UseRemoteBrowser(browsersvc.NewHTTPRemoteBrowser(cfg.AgentBrowserURL, cfg.AgentBrowserToken))
	}
	var browserChrome controllers.BrowserChromeService
	if chrome != nil {
		browserService.UseChrome(chrome.broker, chrome.targets, log)
		browserChrome = chrome
	}
	cancelBrowserSession.Store(browserService)
	browserLive := httpd.NewBrowserLiveHub(browserStreamBroker, sessionSvc, func() bool {
		state, err := mobilebridge.Load(bs.ConfigPath)
		return err == nil && state.Enabled && state.BrowserRemoteAccess
	}, log)
	bs.OnBrowserRemoteAccessDisabled = browserLive.CloseAll

	// Standalone shell terminals: user-opened shells with no agent session
	// behind them. They reuse the same runtime adapter (and therefore the same
	// terminal mux) as session panes, but keep their own ids, storage, and
	// lifetime — see internal/service/shellterm.
	shellTermSvc := startShellTerminals(ctx, cfg, runtimeAdapter, store, projectSvc, sessionSvc, termMgr, log)
	if agentSvc != nil {
		shellTermSvc.SetAgentResolver(agentSvc)
	}
	var shellTrackers []shelltermsvc.TerminalTracker
	// Agents started by hand in a shell give its tab their logo and status.
	if rt, ok := runtimeAdapter.(shellagent.Runtime); ok {
		shellAgents := shellagent.NewManager(ctx, rt, agents, log)
		shellAgents.SetHarnessRecorder(shellTermSvc.RecordShellAgent)
		shellTermSvc.SetForegroundReader(shellAgents)
		shellTrackers = append(shellTrackers, shellAgents)
		termMgr.SetShellAgents(shellAgents)
	}
	// Titles are followed whether or not any terminal UI is open.
	if rt, ok := runtimeAdapter.(ports.TerminalTitleWatcher); ok {
		titles := terminaltitle.NewManager(ctx, rt, store, log)
		shellTrackers = append(shellTrackers, titles)
		go titles.Run(ctx, cdcPipe.Broadcaster)
	}
	shellTermSvc.SetTerminalTrackers(ctx, shellTrackers...)
	systemChecks.SetGitHubAuthTerminalOpener(shellTermSvc)
	agentAuthSvc := agentauth.NewWithAgentResolver(hostCommands, agentSvc, shellTermSvc, cfg.DataDir)
	defer agentAuthSvc.Close()
	agentAuthSvc.SetEndpointChanged(func(string) { agentAccountSvc.NotifyCustomEndpointChanged() })
	agentSvc.SetCodexAccountLoginTerminalOpener(shellTermSvc)
	agentAccountSvc.SetTerminals(shellTermSvc)
	agentAccountSvc.SetUILogin(accountUILogin{auth: agentAuthSvc})
	// Late-bound so Kill/Cleanup close a session's scoped shells before its
	// worktree is torn down (shellTermSvc cannot exist before sessMgr does; see
	// SetShellTerminalCloser).
	sessMgr.SetShellTerminalCloser(shellTermSvc)
	var (
		usageCollector *usagesvc.Collector
		usageHookQueue *usagesvc.HookQueue
		usagePipeline  *usagepipeline.Pipeline
		usagePricing   *usagePricingRuntime
	)
	if pricingRuntime, pricingErr := newUsagePricingRuntime(usagePricingRuntimeConfig{
		DataDir:   cfg.DataDir,
		Store:     store,
		Logger:    log,
		LocalOnly: cfg.LocalOnly,
	}); pricingErr != nil {
		log.Warn("usage pricing disabled", "err", pricingErr)
	} else {
		usagePricing = pricingRuntime
		if pricingErr := pricingRuntime.Start(ctx); pricingErr != nil {
			log.Warn("usage pricing startup failed; continuing without catalog enrichment", "err", pricingErr)
		}
		defer func() {
			stop()
			usagePricing.Wait()
		}()
	}
	if roots, rootsErr := usagesvc.DefaultSourceRoots(ctx, cfg.DataDir); rootsErr != nil {
		log.Warn("usage collection disabled", "err", rootsErr)
	} else {
		usageCollector = usagesvc.NewCollector(store, roots, func(reconcile bool) {
			if usagePipeline == nil {
				return
			}
			if reconcile {
				usagePipeline.NotifySourcesChanged()
			} else {
				usagePipeline.NotifyInventoryChanged()
			}
		})
		if usagePricing != nil {
			usageCollector.OnRouteResolved(usagePricing.RepairLegacyAttribution)
		}
		ingestorConfig := usagepipeline.IngestorConfig{}
		if usagePricing != nil {
			ingestorConfig.Pricing = usagePricing.Manager()
			ingestorConfig.OnPricingError = func(err error) {
				log.Warn("usage event pricing failed", "err", err)
			}
			ingestorConfig.RequestAttributionRepair = usagePricing.RepairLegacyAttribution
		}
		ingestor := usagepipeline.NewIngestor(store, ingestorConfig)
		usagePipeline = usagepipeline.NewPipeline(store, ingestor, usagePipelineWatchRoots(roots), usagepipeline.CoordinatorConfig{
			Logger:     log,
			Initialize: usageCollector.BackfillActive,
			WatchRoots: func(watchCtx context.Context) ([]string, error) {
				qwenRoots, err := usageCollector.QwenWatchRoots(watchCtx)
				if err != nil {
					return nil, err
				}
				return append(usagePipelineWatchRoots(roots), qwenRoots...), nil
			},
			Reconcile: func(reconcileCtx context.Context) error {
				return usageCollector.ReconcileSources(reconcileCtx, 0)
			},
			ReconcilePath: usageCollector.ReconcilePath,
		})
		// Safety-net reconcile tick. The pipeline is event-driven otherwise:
		// a silently lost fsnotify watch or a resume transcript that arrived
		// without a hook would otherwise never be re-checked. NotifySourcesChanged
		// fans into the coordinator's refresh, which reconciles sources (registering
		// continuation transcripts) and rebuilds the watch set. Survives
		// coordinator restarts because the pipeline forwards to the live instance.
		go func() {
			defer sentryobs.RecoverBackground()
			ticker := time.NewTicker(usageReconcileTick)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					usagePipeline.NotifySourcesChanged()
				}
			}
		}()
		// The agent waits for every hook, and a usage scan can hold the
		// collector for seconds, so hooks only queue their usage signal.
		// Termination finalizes through the queue to record those signals first.
		usageHookQueue = usagesvc.NewHookQueue(usageCollector, log)
		go func() {
			defer sentryobs.RecoverBackground()
			usageHookQueue.Run(ctx)
		}()
		lcStack.LCM.SetUsageFinalizer(usageHookQueue)
		if wired, ok := sessMgr.(interface {
			SetBackgroundTaskUsage(sessionmanager.BackgroundTaskUsage)
		}); ok {
			wired.SetBackgroundTaskUsage(usageCollector)
		}
		if wired, ok := sessMgr.(interface {
			SetChatUsageRouteRecorder(sessionmanager.ChatUsageRouteRecorder)
		}); ok {
			wired.SetChatUsageRouteRecorder(usageCollector)
		}
		if wired, ok := sessMgr.(interface {
			SetUsageFlusher(sessionmanager.UsageFlusher)
		}); ok {
			wired.SetUsageFlusher(usagePipeline)
		}
	}
	lcStack.scmDone = startSCMObserver(backgroundForgeCtx, store, lcStack.LCM, sessionSvc, cfg.GitLab, reviewRefresher, telemetrySink, prWatchWiring{
		allowed: cfg.PRWatch,
		enabled: func(ctx context.Context) bool {
			return settingsSvc.OrchestratorMode(ctx).WithDefault() == domain.OrchestratorModeV2
		},
		matched:  healthLoop.Poke,
		watching: followUpSvc.SetPRWatching,
	}, log)
	var prActions prsvc.ActionManager
	prReader := newMultiSCMProvider(cfg.GitLab, log)
	// A nil service leaves the route answering 501, so chat PR links fall
	// back to their plain chip; an interface holding a nil pointer would not.
	var prPreview controllers.PRPreviewService
	if prReader != nil {
		prPreview = prpreviewsvc.New(prReader)
	}
	prMerger := newMultiSCMMerger(cfg.GitLab, log)
	if prReader != nil && prMerger != nil {
		prActions = prsvc.NewActionService(prsvc.ActionDeps{
			Store:         store,
			Merger:        prMerger,
			Reader:        prReader,
			Resolver:      prReader,
			Writer:        store,
			MergeWriter:   store,
			ThreadWriter:  store,
			StateChanger:  prReader,
			StateWriter:   store,
			Commenter:     prReader,
			CommentWriter: store,
			Refresher:     reviewRefresher,
			Attachments:   prReader,
			Stacker:       prReader,
			HeadChecks:    prReader,
			Queuer:        prReader,
			AdminMerge:    prReader,
			Details:       store,
			Lifecycle:     lcStack.LCM,
			Logger:        log,
		})
	} else {
		log.Warn("pr action service disabled: no usable SCM provider")
	}

	// Codex switch recovery is best effort and never blocks unrelated daemon
	// startup. Its own credential gate still protects any local mutation.
	steps.done(stepServicesSetup)
	if reconcileErr := agentSvc.ReconcileCodexAccountSwitches(ctx); reconcileErr != nil {
		log.Warn("Codex account switch recovery deferred", "err", reconcileErr)
	}
	steps.done(stepCodexRecovery)

	// Durable interface-transition recovery is the startup
	// safety boundary. The in-memory input fence disappeared with the previous
	// daemon; every active saga must be closed or explicitly quarantined before
	// binding a usable API, without accidentally reopening input. Runtime/worktree
	// restoration follows in the background after the listener is live.
	if reconcileErr := sessMgr.ReconcileStartupSafety(ctx); reconcileErr != nil {
		stop()
		managedPreview.Close()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return errors.Errorf("reconcile sessions on boot: %w", reconcileErr)
	}
	steps.done(stepStartupReconcile)
	go func() {
		defer sentryobs.RecoverBackground()
		if err := sessMgr.RefreshReposFiles(ctx); err != nil {
			log.Warn("refresh REPOS.md on boot", "error", err)
		}
	}()
	agentSvc.WarmCodexAccounts()
	automationSvc, automationDone := startAutomations(ctx, store, sessionSvc, sessMgr, telemetrySink, log)
	lcStack.automationDone = automationDone
	autoReview := autoreview.New(store, reviewSvc, autoreview.Config{Logger: log})
	lcStack.autoReviewDone = autoReview.Start(ctx)
	lcStack.reviewDoneDone = lcStack.LCM.StartReviewDoneSweepStaggered(ctx, 0, 19*time.Second)
	// Push-device registry: persisted phones that receive OS push notifications.
	// A load failure must not block boot — degrade to no push rather than refusing
	// to start the daemon. pushRegistry (interface) is assigned only when load
	// succeeds so a failure leaves a true nil interface (not a non-nil interface
	// wrapping a nil pointer), which the controller's nil guard relies on to
	// return 501. pushDevices keeps the concrete registry for the dispatcher.
	// deviceRoster (interface) mirrors the same nil-guard as pushRegistry: it is
	// assigned only when load succeeds, so a failed load leaves a true nil
	// interface rather than a non-nil interface wrapping a nil *DeviceRegistry
	// (which would panic on first method call). The roster controller answers
	// 503 DEVICE_REGISTRY_UNAVAILABLE in that state instead of crashing or
	// silently no-oping.
	var (
		pushRegistry controllers.PushRegistry
		pushDevices  *mobilebridge.DeviceRegistry
		deviceRoster controllers.DeviceRoster
	)
	if reg, regErr := mobilebridge.LoadRegistry(mobilebridge.PushDevicesPath(cfg.DataDir)); regErr != nil {
		log.Warn("load push device registry failed; push notifications disabled", "err", regErr)
	} else {
		pushRegistry = reg
		pushDevices = reg
		deviceRoster = reg
		bs.PushDevices = reg
	}

	// One presence tracker instance shared by APIDeps.Presence (the
	// heartbeat middleware that touches it) and APIDeps.DeviceLive (the roster
	// controller that reads it) — must be the same instance or every device
	// would silently report offline.
	presenceTracker := presence.NewTracker()

	// Managed remote-access connector. Reap first: a daemon that died without
	// stopping its connector leaves a public tunnel to this machine running
	// with nobody watching it.
	tunnelPID := mobilebridge.TunnelPIDPath(cfg.DataDir)
	if reapErr := mobilebridge.ReapStaleTunnel(tunnelPID, mobilebridge.IsLiveCloudflared, mobilebridge.KillProcess); reapErr != nil {
		log.Warn("could not reap a stale mobile tunnel", "error", reapErr)
	}
	managedTunnel := func(res mobilebridge.CloudflaredResolution) controllers.TunnelController {
		if cfg.LocalOnly {
			return nil
		}
		log.Info("mobile remote access available", "cloudflared", res.Path, "source", res.Source)
		deps := mobilebridge.ManagedTunnelDeps{Binary: res.Path, PIDPath: tunnelPID, Log: log}
		// A machine a signed-in device links gets a fixed address from AO
		// Cloud; it needs the host identity that AO Cloud registered.
		if cfg.CloudControlPlaneURL != "" && hostIdentity.HostID != "" {
			deps.Fixed = mobilebridge.NewFixedTunnelSource(cfg.CloudControlPlaneURL, cfg.DataDir)
			deps.HostID = hostIdentity.HostID
		}
		return mobilebridge.NewManagedTunnel(deps)
	}
	// Looked up again whenever the bridge is enabled, so a cloudflared installed
	// since boot is picked up without restarting AO. Finding none on a machine
	// an AO account links starts AO's own pinned download, and the connector
	// starts once it lands. Any other machine waits for the desktop's Install,
	// as before fixed addresses.
	bs.ConnectorInstalling = systemInstall.CloudflaredInstalling
	bs.ResolveTunnel = func() controllers.TunnelController {
		res := mobilebridge.ResolveCloudflared(mobilebridge.LocalCloudflaredLookup(cfg.DataDir, systeminstall.PinnedCloudflared))
		if res.NeedsInstall {
			if st, err := mobilebridge.Load(bs.ConfigPath); err == nil && st.AccountTokenHash != "" {
				systemInstall.DownloadCloudflaredInBackground(bs.ConnectorInstalled)
			}
			return nil
		}
		return managedTunnel(res)
	}
	// A system cloudflared is version-checked by running it (30-120ms, up to a
	// 5s timeout), so resolve off the boot path. Status reads and anything that
	// needs a connector, such as restoring an enabled bridge, wait for this
	// lookup rather than racing it.
	bs.ResolveTunnelInBackground(func() controllers.TunnelController {
		res := mobilebridge.ResolveCloudflared(mobilebridge.LocalCloudflaredLookup(cfg.DataDir, systeminstall.PinnedCloudflared))
		if res.NeedsInstall {
			// Not fatal: the LAN and Tailscale endpoints still work, and Connect
			// Mobile behaves exactly as it did before remote access existed.
			log.Info("mobile remote access unavailable; cloudflared not installed",
				"rejectedSystemPath", res.SystemPath)
			return nil
		}
		return managedTunnel(res)
	})

	bs.HostID = hostIdentity.HostID
	// Pushes include the authoritative host identity so a phone can reject
	// same-numbered sessions on another machine. No identity means no push.
	// Desktops report while the person is using them, so a phone is not buzzed
	// for a notification the desktop is already showing.
	if pushDevices != nil && hostIdentity.HostID != "" && !cfg.LocalOnly {
		dispatcher := push.NewDispatcher(notificationHub, pushDevices, push.NewExpoClient(os.Getenv("EXPO_ACCESS_TOKEN")), hostIdentity.HostID, log).
			WithAttention(desktopAttention).
			WithOrchestrators(pushOrchestrators{sessions: store, settings: settingsSvc, identities: projectSvc}).
			WithPullRequests(store)
		dispatcher.SetTelemetry(notificationTelemetry)
		go func() {
			defer sentryobs.RecoverBackground()
			dispatcher.Run(ctx)
		}()
	}
	go func() {
		defer sentryobs.RecoverBackground()
		defer stopWebhookEvents()
		webhooks.Run(ctx, webhookEvents)
	}()
	if mobilebridge.KeepAwakeSupported() {
		ka := mobilebridge.NewKeepAwake(os.Getpid())
		ka.SetLidController(mobilebridge.NewLidAwake(os.Getpid(), os.Getenv("AO_WAKE_HELPER"), cfg.DataDir))
		bs.KeepAwake = ka
	}
	awakeHost := awakesvc.NewHost(os.Getpid(), os.Getenv("AO_WAKE_HELPER"), cfg.DataDir)
	awakeSvc, stopAwake := startAwake(ctx, store, awakeHost, log)
	defer stopAwake()
	var nativeSessions ports.AgentNativeSessionResolver
	if codewhaleAgent, ok := agents.Agent(domain.HarnessCodewhale); ok {
		nativeSessions, _ = codewhaleAgent.(ports.AgentNativeSessionResolver)
	}

	// Terminal hooks pass the hook process gate: a Claude process other than
	// the session's own must not replace its activity or transcript.
	hookActivity := hookprocess.New(lcStack.LCM, store, runtimeAdapter, nil, log)
	var usageHooks controllers.UsageHookRecorder = usageCollector
	if usageHookQueue != nil {
		usageHooks = usageHookQueue
	}
	deviceSvc := newDeviceService(cfg.DataDir, sessionSvc, store, log)
	sessMgr.SetDevicesOffered(deviceSvc.Offered)
	hostUpdates := hostupdate.Off(cfg.Telemetry.AppVersion)
	var linkPreviews controllers.LinkPreviewService
	if !cfg.LocalOnly {
		hostUpdates = hostupdate.New(cfg.Telemetry.AppVersion, cfg.DataDir, browserBroker)
		linkPreviews = linkpreviewsvc.New(nil)
	}
	srv, err := httpd.NewWithDeps(cfg, log, termMgr, httpd.APIDeps{
		OrchestratorMode:     settingsSvc.OrchestratorMode,
		LoadOrchestratorMode: settingsSvc.LoadOrchestratorMode,
		ActiveWorkers: func(ctx context.Context) ([]string, error) {
			ids, err := sessMgr.ActiveWorkerIDs(ctx)
			if err != nil {
				return nil, err
			}
			out := make([]string, len(ids))
			for i, id := range ids {
				out[i] = string(id)
			}
			return out, nil
		},

		SessionForks:       sessionForkSvc,
		Awake:              awakeSvc,
		Projects:           projectSvc,
		ArtifactVersions:   lcStack.ArtifactVersions,
		ShareLinks:         sessionSvc.ShareLinks(),
		HostID:             hostIdentity.HostID,
		CloudAccess:        store,
		Endpoints:          bs,
		HostUpdate:         hostUpdates,
		Agents:             agentSvc,
		CodexAccounts:      agentSvc,
		AgentAccounts:      freshAccountUsage{agentAccountSvc, usagePipeline},
		SystemChecks:       systemChecks,
		Installer:          systemInstall,
		Dictation:          dictationService,
		ComputerUse:        computerUse,
		Sessions:           sessionSvc,
		SessionMoves:       sessionSvc,
		Automations:        automationSvc,
		DesktopWorkspaces:  sessionSvc,
		PRs:                prActions,
		Reviews:            reviewSvc,
		AutoReview:         autoReview,
		Notifications:      notifier,
		Reports:            reportSvc,
		FollowUps:          followUpSvc,
		SlackSends:         slackSendSvc,
		NeedsYou:           needsYou,
		Routines:           orchestratorevent.NewRoutineStatuses(store, nil, sessionmanager.MachineLocation(ctx)),
		SessionFolders:     sessionfolder.New(store),
		NotificationStream: notificationHub,
		Push:               pushRegistry,
		Webhook:            webhooks,
		Attention:          desktopAttention,
		Presence:           presenceTracker,
		ClientTimeZone:     clienttz.NewRecorder(ctx, cfg.DataDir),
		DeviceRoster:       deviceRoster,
		DeviceLive:         presenceTracker,
		DeviceAccess:       bs,
		AccessDevices:      accessDevices,
		Access:             agentTokens,
		Import:             importsvc.New(importsvc.Deps{Store: store}),
		SessionImport:      sessionImportSvc,
		Directories:        fsbrowsersvc.New(),
		ShellTerminals:     shellTermSvc,
		PaneTerminals:      shellTermSvc,
		RepoSetup:          reposetup.New(reposetup.Deps{}),
		Connectors:         connectorSvc,
		AOMCP:              aoMCP,
		AgentAuth:          agentAuthSvc,
		CodexPlugins: codexplugins.New(codexappserver.NewPluginFactory(func(resolveCtx context.Context) (string, error) {
			return codexagent.New().ResolveBinary(resolveCtx)
		}, codexHome, log)),
		AgentMCP: agentmcp.New(agentmcp.Deps{
			Binary: func(ctx context.Context, h domain.AgentHarness) (string, error) {
				if h == domain.HarnessCodex {
					return codexPlugin.ResolveBinary(ctx)
				}
				return claudecodeagent.New().ResolveBinary(ctx)
			},
			AccountEnv:   agentAccountSvc.DefaultAccountEnv,
			CodexHome:    codexHome,
			ClaudeConfig: func() string { _, config := claudeDeviceConfig(); return config }(),
			Spawn: func(ctx context.Context, argv, env []string) (ports.Stream, error) {
				return ptyexec.Spawn(ctx, argv, env, 24, 4000)
			},
		}),
		GitHub:             newGitHubStatusService(githubpat.New(cfg.DataDir), prReader),
		GitHubRepos:        githubRepos,
		Conversations:      sessionConversationService{Service: chatSvc, sessions: sessMgr, subagents: subagents},
		SideArtifacts:      chatSvc,
		BotMentions:        botMentions,
		ConversationSearch: store,
		TaskStatus:         taskStatus,
		Settings:           settingsSvc,
		ClaudeInChrome:     chromeStatus,
		ScriptsAvailable:   scriptsAvailable,
		CDC:                store,
		Events:             cdcPipe.Broadcaster,
		TaskChanges:        chatSvc.SubscribeBackgroundTasks,
		ChatDeltas:         chatSvc.SubscribeChatDeltas,
		Activity:           hookActivity,
		PRRefresh:          reviewRefresher,
		CreatedPRs:         createdPRs,
		NativeSessions:     nativeSessions,
		TerminalReplies:    agents,
		UsageHooks:         usageHooks,
		UsageSummary:       freshUsageSummary{usagesvc.NewSummaryReader(store), usagePipeline},
		UsageReport:        freshUsageReport{usageReportReader(store, usagePricing), usagePipeline},
		UsageLimitHistory:  usagesvc.NewLimitHistoryReader(store, agentAccountSvc),
		UsageLimitSetting:  store,
		UsagePrices:        usagePrices(usagePricing),
		SessionMemory:      memoryReader,
		SessionSteps:       lcStack.LCM,
		LatestMessages:     store,
		SessionReads:       store,
		Notify:             notificationWriter.Notify,
		Telemetry:          telemetrySink,
		TelemetryIdentity:  telemetryIdentity,
		LifetimeSessions:   store.LifetimeSessions,
		LifetimeWork:       store.LifetimeWorkSessions,
		DaemonVersion:      cfg.Telemetry.AppVersion,
		UsageFlush: func(ctx context.Context) {
			if usage != nil {
				usage.flush(ctx, false)
			}
		},
		SessionStateCounts: sessionStates.Counts,
		SessionStatesQuit: func(ctx context.Context, method string, hidden bool) {
			// The desktop stops waiting after 1 s; finish the send regardless.
			sessionStates.Quit(context.WithoutCancel(ctx), method, hidden)
		},
		Mobile:      mc,
		BrowserLive: browserLive,
		DevImport: devimportsvc.New(devimportsvc.Deps{
			Store:         store,
			TargetDataDir: cfg.DataDir,
			OpenSource: func(ctx context.Context, dataDir string) (devimportsvc.SourceStore, error) {
				return sqlite.OpenReadOnly(ctx, dataDir)
			},
		}),
		Browser:                  browserService,
		BrowserChrome:            browserChrome,
		Panes:                    paneBroker,
		CloudSuggestions:         cloudsuggest.NewBroker(),
		LinkPreview:              linkPreviews,
		PRPreview:                prPreview,
		SessionSearch:            sessionSearchSvc,
		PreviewServer:            managedPreview,
		Devices:                  deviceSvc,
		Storage:                  deviceSvc,
		SessionCapabilities:      browserAuthority,
		ShellPreviewCapabilities: shellTermSvc,
	})
	if err != nil {
		stop()
		if devErr := deviceSvc.Shutdown(); devErr != nil {
			log.Error("device support shutdown", "err", devErr)
		}
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return err
	}
	browserLive.SetLoopbackBaseURL("http://" + srv.Addr().String())
	connectorSvc.SetBaseURL("http://" + srv.Addr().String())
	aoMCP.SetBaseURL("http://" + srv.Addr().String())
	previewDone := preview.NewPoller(store, sessionSvc, "http://"+srv.Addr().String(), preview.PollerConfig{
		Logger:       log,
		Wake:         cdcPipe.sessionChanges(),
		IdleInterval: previewIdlePollInterval,
	}).Start(ctx)
	_ = os.Unsetenv(browserruntime.RuntimeAddressEnv)
	if ln, addr, err := browserruntime.Listen(cfg.RunFilePath); err != nil {
		log.Warn("browser runtime: listener unavailable; agent browser control disabled", "err", err)
	} else {
		if err := os.Setenv(browserruntime.RuntimeAddressEnv, addr); err != nil {
			_ = ln.Close()
			return errors.Errorf("publish browser runtime address: %w", err)
		}
		log.Info("browser runtime: listening", "addr", addr)
		go func() {
			defer sentryobs.RecoverBackground()
			if err := browserBroker.Serve(ctx, ln); err != nil {
				log.Warn("browser runtime: serve stopped with error", "err", err)
			}
		}()
	}
	if chrome != nil {
		if err := chrome.serve(ctx, cfg.RunFilePath); err != nil {
			log.Warn("browser chrome: listener unavailable; Chrome mode disabled", "err", err)
		}
	}
	_ = os.Unsetenv(browserstream.RuntimeAddressEnv)
	if ln, addr, err := browserstream.Listen(cfg.RunFilePath); err != nil {
		log.Warn("browser stream: listener unavailable; mobile live browser disabled", "err", err)
	} else {
		if err := os.Setenv(browserstream.RuntimeAddressEnv, addr); err != nil {
			_ = ln.Close()
			return errors.Errorf("publish browser stream address: %w", err)
		}
		log.Info("browser stream: listening", "addr", addr)
		go func() {
			defer sentryobs.RecoverBackground()
			if err := browserStreamBroker.Serve(ctx, ln); err != nil {
				log.Warn("browser stream: serve stopped with error", "err", err)
			}
		}()
	}
	var usageDone <-chan struct{}

	// Late-bind: the LAN listener shares the exact loopback router instance so
	// the LAN surface and loopback surface never drift apart.
	lan := httpd.NewMobileLAN(srv.Handler(), hostIdentity.HostID, mobilebridge.DefaultPort, log, telemetrySink)
	lan.SetLender(lender)
	lan.UseDeviceCredentials(accessDevices, pairingCodes)
	lan.UseAgentTokens(agentTokens)
	if tcp, ok := srv.Addr().(*net.TCPAddr); ok {
		lan.SetDaemonPort(tcp.Port)
	}
	bs.LAN = lan

	// Restore Connect Mobile across a daemon restart: if the bridge was left
	// enabled, re-arm the listener on its last port with the same password
	// hash so an already-paired phone keeps working with no new password, and
	// (via bs.RestoreOnBoot) re-apply the secure-pairing proxy against the
	// port Start actually bound. Routed through bs, not lan directly, so the
	// proxy never gets pinned to a dead port after an ephemeral fallback.
	// Saved wake ownership is restored even when Connect Mobile is off.
	// Best-effort: never blocks boot.
	if err := restoreMobileOnBoot(mobilebridge.Path(cfg.DataDir), bs); err != nil {
		log.Warn("restore mobile and awake settings on boot failed", "err", err)
	}
	if !cfg.LocalOnly {
		go func() {
			defer sentryobs.RecoverBackground()
			runRemoteHostAddressPublisher(ctx, bs, slack, log)
		}()
	}

	if usagePipeline != nil {
		usageDone = usagePipeline.Start(ctx)
	}
	// ponytail: 5s tolerates a brief frontend restart; tune if dev hot-reload trips it.
	const supervisorGrace = 5 * time.Second

	if ln, addr, err := supervisor.Listen(cfg.RunFilePath); err != nil {
		// Non-fatal: without the link the daemon still works (e.g. headless "ao start"),
		// it just will not auto-stop when a frontend dies. Do not block startup on it.
		log.Warn("supervisor: listener unavailable; frontend-death auto-stop disabled", "err", err)
	} else {
		log.Info("supervisor: listening", "addr", addr)
		sup := supervisor.New(supervisorGrace, func() {
			lifecycle.Record("supervisor_link_lost", map[string]any{"graceMs": supervisorGrace.Milliseconds()})
			srv.RequestShutdownAfterDesktopExit()
		}, log)
		go func() {
			defer sentryobs.RecoverBackground()
			if err := sup.Serve(ctx, ln); err != nil {
				log.Warn("supervisor: serve stopped with error", "err", err)
			}
		}()
	}

	var startupReconcileDone <-chan struct{}
	var usageLimitResumeDone <-chan struct{}
	runErr := srv.RunWithReady(ctx, func() {
		steps.done(stepListen)
		emitStartupSteps(telemetrySink, daemonReadyEvent, steps, daemonReadyTotal)
		deviceSvc.Start()
		// Agent-readiness warming is advisory and idempotent, and request paths
		// lazily Ensure on demand. Kick it here, after the listener is live, so its
		// bounded subprocess probes no longer contend with the synchronous
		// migration and fencing reconcile that gate the port bind.
		readinessDone := agentSvc.WarmReadiness()
		if cfg.HarnessUpdateChecks {
			go func() {
				defer sentryobs.RecoverBackground()
				watchInstalledHarnessUpdates(ctx, readinessDone, cfg.HarnessUpdateInterval, agentSvc.EnsureInstallationReadiness, func(ctx context.Context, target systeminstall.Target, refresh bool) (systeminstall.UpdateAdvisory, error) {
					return systemInstall.UpdateAdvisory(ctx, target, refresh)
				}, log)
			}()
		}
		done := make(chan struct{})
		startupReconcileDone = done
		go func() {
			defer sentryobs.RecoverBackground()
			defer close(done)
			defer lcStack.StartReaperLoop()
			restore := newStartupSteps(time.Now(), time.Now)
			if reconcileErr := reconcilePersistentChatHosts(ctx, cfg.DataDir, store, cfg.AppRunID); reconcileErr != nil {
				log.Error("persistent chat host reconciliation on boot failed", "err", reconcileErr)
				sentryobs.CaptureBackground(ctx, reconcileErr, "chat", "reconcile", map[string]string{"reason": "chat_host"})
			}
			restore.done(stepChatHosts)
			close(persistentHostsReconciled)
			// Reviewer-owned Chat controllers wait for persistent host reconciliation.
			// Recover them only after the listener is ready and the gate is closed, or
			// startup can deadlock before the daemon binds its port.
			go func() {
				defer sentryobs.RecoverBackground()
				defer close(reviewerChatsRecovered)
				if reconcileErr := reviewSvc.RecoverChatReviewers(ctx); reconcileErr != nil {
					log.Warn("reviewer chat recovery deferred", "err", reconcileErr)
				}
			}()
			if reconcileErr := sessMgr.ReconcileBackground(ctx); reconcileErr != nil {
				log.Error("background session reconciliation on boot failed", "err", reconcileErr)
			}
			restore.done(stepSessions)
			<-reviewerChatsRecovered
			restore.done(stepReviewerRecovery)
			if reconcileErr := lcStack.ReconcileRuntime(ctx); reconcileErr != nil {
				log.Error("background agent-process reconciliation on boot failed", "err", reconcileErr)
				sentryobs.CaptureBackground(ctx, reconcileErr, "lifecycle", "reconcile", map[string]string{"reason": "runtime"})
			}
			restore.done(stepRuntime)
			if moveErr := sessMgr.MoveTerminalOrchestratorsToChat(ctx); moveErr != nil {
				log.Warn("move terminal orchestrators to chat on boot", "err", moveErr)
			}
			// A restore cut short by shutdown is not a startup measurement.
			if ctx.Err() == nil {
				emitStartupSteps(telemetrySink, daemonStartupReconciledEvent, restore, daemonReconcileTotal)
			}
		}()
		go func() {
			defer sentryobs.RecoverBackground()
			// The session operation gate skips reconciliation in progress, so
			// a slow provider reconnect must not stall hibernation of others.
			timer := time.NewTimer(chatHibernateSweepTick + 7*time.Second)
			defer timer.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-timer.C:
					timer.Reset(chatHibernateSweepTick)
					sweep := sessMgr.HibernateIdleSubagents
					if settingsSvc.ChatHibernationEnabled() {
						sweep = sessMgr.HibernateIdleChats
					}
					if err := sweep(ctx); err != nil && ctx.Err() == nil {
						log.Warn("idle Chat hibernation failed", "err", err)
					}
					chatSvc.RefreshStaleEndpoints(ctx)
				}
			}
		}()
		go func() {
			defer sentryobs.RecoverBackground()
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			if err := sessMgr.RefreshOrchestratorPromptsAfterStart(ctx); err != nil && ctx.Err() == nil {
				log.Warn("refresh orchestrator prompts after start", "err", err)
			}
		}()
		go func() {
			defer sentryobs.RecoverBackground()
			// After boot reconciliation, so reattached providers are not
			// restarted; then a change to Claude's own setting is picked up.
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			close(claudeInChromeReady)
			timer := time.NewTimer(claudeInChromeCheckTick + 4*time.Second)
			defer timer.Stop()
			for {
				sessMgr.RefreshClaudeInChrome(ctx)
				select {
				case <-ctx.Done():
					return
				case <-timer.C:
					timer.Reset(claudeInChromeCheckTick)
				}
			}
		}()
		go func() {
			defer sentryobs.RecoverBackground()
			// Boot restore and reconciliation settle which terminated sessions
			// are coming back before this pass looks at any of them.
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			ticker := time.NewTicker(workspaceCleanupSweepTick)
			defer ticker.Stop()
			for {
				if err := sessMgr.ReconcileWorkspaceCleanup(ctx); err != nil && ctx.Err() == nil {
					log.Warn("workspace cleanup reconcile failed", "err", err)
				}
				reapForkSeeds(ctx, cfg.DataDir, store, log)
				if settings, err := settingsSvc.Get(ctx); err != nil {
					log.Warn("read session retention", "err", err)
				} else if err := sessionSvc.DeleteExpired(ctx, settings.SessionRetentionDays); err != nil && ctx.Err() == nil {
					log.Warn("delete expired sessions failed", "err", err)
				}
				archiveMergedWorkers()
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
		go func() {
			defer sentryobs.RecoverBackground()
			runProviderEventRetention(ctx, done, store, log)
		}()
		resumeDone := make(chan struct{})
		usageLimitResumeDone = resumeDone
		go func() {
			defer sentryobs.RecoverBackground()
			defer close(resumeDone)
			var sweeps sync.WaitGroup
			defer sweeps.Wait()
			// Recovery must attach existing provider work before scheduled retries
			// inspect controller readiness. The durable opt-in survives shutdown.
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			// Every second while a turn is armed or resuming, an account handoff
			// is in flight, or handoff is on; otherwise every usageLimitIdleRescan.
			// Arming a turn or turning handoff on wakes the loop at once.
			timer := time.NewTimer(time.Second)
			defer timer.Stop()
			armed := chatSvc.AutoResumeArmed()
			firstIdle := true
			for {
				if ctx.Err() != nil {
					return
				}
				// The service bounds overlapping scans and provider attempts. A wake
				// must not stop the next tick discovering another session's deadline.
				sweeps.Go(func() {
					defer sentryobs.RecoverBackground()
					if err := chatSvc.ResumeUsageLimitedTurns(ctx); err != nil && ctx.Err() == nil {
						log.Warn("usage-limit auto-resume failed", "err", err)
					}
				})
				sweeps.Go(func() {
					defer sentryobs.RecoverBackground()
					if err := chatSvc.HandoffUsageLimitedTurns(ctx); err != nil && ctx.Err() == nil {
						log.Warn("usage-limit account handoff failed", "err", err)
					}
				})
				wait := time.Second
				if chatSvc.AutoResumeIdle() && chatSvc.AccountHandoffIdle() && !settingsSvc.AccountHandoffEnabled(ctx) {
					wait = usageLimitIdleRescan
					if firstIdle {
						wait += usageLimitIdleStartOffset
						firstIdle = false
					}
				}
				timer.Reset(wait)
				select {
				case <-ctx.Done():
					return
				case <-timer.C:
				case <-armed:
				case <-accountHandoffChanged:
				}
			}
		}()
		go func() {
			defer sentryobs.RecoverBackground()
			runVersionRefreshSweep(ctx, cfg, settingsSvc, sessMgr, systemInstall, startupReconcileDone, log)
		}()
	})

	shutdownFields := map[string]any{
		"stopAgents":       srv.StopAgentsRequested(),
		"forceStopWorkers": srv.ForceStopWorkersRequested(),
	}
	if cause := context.Cause(ctx); cause != nil && ctx.Err() != nil {
		shutdownFields["cause"] = "signal"
		shutdownFields["signal"] = cause.Error()
	} else if runErr != nil {
		shutdownFields["cause"] = "server_error"
	} else {
		shutdownFields["cause"] = "requested"
	}
	lifecycle.RecordError("daemon_shutdown_begin", runErr, shutdownFields)

	// Both graceful shutdown paths (SIGTERM and POST /shutdown) funnel through
	// srv.Run returning. Desktop exit, including loss of its supervisor, requests
	// agent shutdown; daemon replacement preserves processes for the next boot.

	// Shut the background goroutines down in order: cancel the context FIRST so
	// their loops exit, then wait for them to drain. Doing this explicitly (not
	// via defer) avoids the LIFO trap where a Stop() that blocks on ctx-cancel
	// runs before the cancel: a non-signal exit path would hang otherwise.
	// stop only cancels workers; deferred stopSignals keeps a second automatic
	// SIGTERM from terminating the process while installer restoration runs.
	stop()
	if usageLimitResumeDone != nil {
		<-usageLimitResumeDone
	}
	installStopCtx, installStopCancel := context.WithTimeout(context.Background(), installerShutdownTimeout)
	if err := systemInstall.Close(installStopCtx); err != nil {
		log.Error("harness installer shutdown", "err", err)
	}
	installStopCancel()
	computerUseStopCtx, computerUseStopCancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	if err := computerUse.Close(computerUseStopCtx); err != nil {
		log.Error("computer use shutdown", "err", err)
	}
	computerUseStopCancel()
	if startupReconcileDone != nil {
		<-startupReconcileDone
	}
	if closer, ok := prActions.(interface{ Close(context.Context) error }); ok {
		prStopCtx, prStopCancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		if err := closer.Close(prStopCtx); err != nil {
			log.Error("pr action shutdown", "err", err)
		}
		prStopCancel()
	}
	backgroundStopCtx, backgroundStopCancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	if err := sessMgr.WaitBackgroundWorkers(backgroundStopCtx); err != nil {
		log.Error("session background worker shutdown", "err", err)
	}
	backgroundStopCancel()
	switchStopCtx, switchCancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	if err := sessMgr.WaitAgentSwitchWorkers(switchStopCtx); err != nil {
		log.Error("interface recovery worker shutdown", "err", err)
	}
	switchCancel()
	codexSwitchStopCtx, codexSwitchCancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	if err := agentSvc.WaitCodexAccountSwitchWorkers(codexSwitchStopCtx); err != nil {
		log.Error("Codex account switch worker shutdown", "err", err)
	}
	codexSwitchCancel()
	managedPreview.Close()
	if err := deviceSvc.Shutdown(); err != nil {
		log.Error("device support shutdown", "err", err)
	}
	<-previewDone
	// Daemon replacement detaches providers. Desktop exit stops processes
	// while keeping the sessions and worktrees available for resume.
	chatStopTimeout := cfg.ShutdownTimeout
	if srv.StopAgentsRequested() || srv.ForceStopWorkersRequested() || srv.ExplicitStopRequested() {
		chatStopTimeout = max(chatStopTimeout, 30*time.Second)
	}
	chatStopCtx, chatCancel := context.WithTimeout(context.Background(), chatStopTimeout)
	switch {
	case srv.ForceStopWorkersRequested():
		if _, err := sessMgr.ForceStopWorkersForShutdown(chatStopCtx, cfg.DataDir, func(id domain.SessionID) (ports.ProcessRoot, bool) {
			pid, startedAt, ok := persistenthost.HostPIDWithStart(cfg.DataDir, string(id))
			if !ok {
				return ports.ProcessRoot{}, false
			}
			return ports.ProcessRoot{PID: pid, StartedBy: startedAt}, true
		}); err != nil {
			log.Error("force stop worker shutdown", "err", err)
		}
		if err := sessMgr.StopOrchestratorsForQuit(chatStopCtx); err != nil {
			log.Error("force stop orchestrator shutdown", "err", err)
		}
		if err := chatSvc.TerminateAll(chatStopCtx); err != nil {
			log.Error("force stop chat shutdown", "err", err)
		}
	case srv.StopAgentsRequested():
		if err := sessMgr.StopAgentsForQuit(chatStopCtx); err != nil {
			log.Error("desktop quit agent shutdown", "err", err)
		}
		if err := chatSvc.TerminateAll(chatStopCtx); err != nil {
			log.Error("desktop quit chat shutdown", "err", err)
		}
	case srv.ExplicitStopRequested():
		if err := sessMgr.StopAgentsForQuit(chatStopCtx); err != nil {
			log.Error("daemon stop agent shutdown", "err", err)
		}
		if err := chatSvc.TerminateAll(chatStopCtx); err != nil {
			log.Error("daemon stop chat shutdown", "err", err)
		}
	default:
		chatSvc.StopAll(chatStopCtx)
	}
	chatCancel()
	if usageDone != nil {
		<-usageDone
	}
	if usagePricing != nil {
		usagePricing.Wait()
	}
	lcStack.Stop()
	// Tear the tailnet proxy down before the listener it fronts. `tailscale
	// serve --bg` state lives in tailscaled and outlives this process, so
	// leaving it would keep publishing a local port that no longer has the
	// authenticated LAN listener behind it. Best-effort and never blocking:
	// boot restore re-applies it against the next bound port.
	bs.ShutdownServe()
	// And the connector before that again, for the same reason: cloudflared is
	// a separate process that outlives this one, so leaving it would keep a
	// public hostname resolving to a port that is about to close. Stopping it
	// does not disable the bridge — boot restore starts a new one.
	bs.ShutdownTunnel()
	bs.ShutdownKeepAwake()
	lanStopCtx, lanCancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer lanCancel()
	if err := lan.Stop(lanStopCtx); err != nil {
		log.Error("mobile LAN listener shutdown", "err", err)
	}
	if err := cdcPipe.Stop(); err != nil {
		log.Error("cdc pipeline shutdown", "err", err)
	}
	return runErr
}

func telemetryAppVersion(configured, buildVersion string) string {
	if configured != "" {
		return configured
	}
	buildVersion = strings.TrimSpace(buildVersion)
	if buildVersion == "dev" {
		return ""
	}
	return buildVersion
}

type reportSemanticSession interface {
	SendSemantic(context.Context, domain.SessionID, string, string) (string, error)
	InterruptTUI(context.Context, domain.SessionID) error
}

// sessionConversationService adds an explicit Stop turn endpoint. The existing
// conversation interrupt keeps its Chat-only contract.
type sessionConversationService struct {
	*chatsvc.Service
	sessions  sessionLifecycle
	subagents *subagentsvc.Watcher
}

// Interrupt stops a chat's turn and the subagents working for it.
func (s sessionConversationService) Interrupt(ctx context.Context, id domain.SessionID) error {
	return s.withSubagents(ctx, id, s.Service.Interrupt(ctx, id))
}

// InterruptTurn leaves the subagents alone when the turn had already ended: a newer turn may have started them.
func (s sessionConversationService) InterruptTurn(ctx context.Context, id domain.SessionID, turnID string) error {
	err := s.InterruptTurnWithCleanup(ctx, id, turnID, func() error {
		return s.withSubagents(ctx, id, nil)
	})
	if errors.Is(err, chatsvc.ErrTurnAlreadyStopped) {
		return nil
	}
	return err
}

// withSubagents stops the subagents of a chat whose own turn was stopped, or had already ended.
func (s sessionConversationService) withSubagents(ctx context.Context, id domain.SessionID, err error) error {
	idle := errors.Is(err, chatsvc.ErrNoActiveTurn) || errors.Is(err, sessionmanager.ErrNoActiveTurn)
	if s.subagents == nil || (err != nil && !idle) {
		return err
	}
	running, stopErr := s.subagents.StopTree(ctx, id)
	if stopErr == nil && idle && !running {
		return err
	}
	return stopErr
}

func (s sessionConversationService) SubagentResult(ctx context.Context, id, reader domain.SessionID) (subagentsvc.Result, error) {
	if s.subagents == nil {
		return subagentsvc.Result{}, subagentsvc.ErrNotSubagent
	}
	result, err := s.subagents.Result(ctx, id, reader)
	if errors.Is(err, subagentsvc.ErrNotSubagent) {
		err = apierr.NotFound("SUBAGENT_NOT_FOUND", "there is no subagent with that session id")
	}
	return result, err
}

func (s sessionConversationService) StopTurn(ctx context.Context, id domain.SessionID) error {
	err := s.Interrupt(ctx, id)
	if errors.Is(err, chatsvc.ErrNotChatMode) {
		err = s.withSubagents(ctx, id, s.sessions.StopTUITurn(ctx, id))
		switch {
		case errors.Is(err, sessionmanager.ErrNotFound):
			return apierr.NotFound("SESSION_NOT_FOUND", "session not found")
		case errors.Is(err, sessionmanager.ErrTerminated):
			return apierr.Conflict("SESSION_TERMINATED", "session is terminated", nil)
		case errors.Is(err, sessionmanager.ErrNoActiveTurn):
			return apierr.Conflict("SESSION_NO_ACTIVE_TURN", "there is no turn in flight to interrupt", nil)
		case errors.Is(err, sessionmanager.ErrInterruptUnsupported):
			return apierr.Conflict("SESSION_INTERRUPT_UNAVAILABLE", "Stop turn is unavailable for this harness; use its terminal controls", nil)
		case errors.Is(err, sessionmanager.ErrComposerBusy):
			return apierr.Conflict("SESSION_COMPOSER_BUSY", "Clear or submit the draft in the terminal before stopping the turn", nil)
		case errors.Is(err, sessionmanager.ErrTurnStopPending):
			return apierr.Conflict("SESSION_TURN_STOP_PENDING", "a stop was already sent for this turn", nil)
		case errors.Is(err, sessionmanager.ErrOperationInProgress):
			return apierr.Conflict("SESSION_OPERATION_IN_PROGRESS", "Another operation is already running on this session", nil)
		}
	}
	return err
}

type reportSemanticDelivery struct {
	chat     *chatsvc.Service
	sessions reportSemanticSession
	store    interface {
		GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	}
}

var errWakeNeverSent = errors.New("the wake ended before it was sent")

// maxUnsentWakes bounds how many turns one wake may use up, so an agent that never takes it cannot keep AO sending.
const maxUnsentWakes = 5

// A prompt normally goes out within milliseconds of its turn's start.
const (
	promptWriteWait = 2 * time.Second
	promptWritePoll = 25 * time.Millisecond
)

// recordedTurn finds the turn a wake is in. It gives a prompt that is just being written time to go out or fail.
func (d reportSemanticDelivery) recordedTurn(ctx context.Context, id domain.SessionID, key string) (domain.ConversationTurn, bool, error) {
	for deadline := time.Now().Add(promptWriteWait); ; {
		turn, found, err := d.chat.TurnByClientMessageID(ctx, id, key)
		if err != nil || !found || turn.State != domain.TurnStateRunning ||
			turn.QueueEnd != domain.ConversationQueueEndUnconfirmed || time.Now().After(deadline) {
			return turn, found, err
		}
		select {
		case <-ctx.Done():
			return domain.ConversationTurn{}, false, ctx.Err()
		case <-time.After(promptWritePoll):
		}
	}
}

// wakeOutcome says why a recorded wake did not reach the agent; nil means it did or will.
func wakeOutcome(turn domain.ConversationTurn) error {
	switch {
	case turn.State == domain.TurnStateQueued:
		return nil
	case turn.QueueEnd == domain.ConversationQueueEndNeverSent:
		return errWakeNeverSent
	case turn.QueueEnd == domain.ConversationQueueEndUnconfirmed && turn.State != domain.TurnStateRunning:
		return reportsvc.ErrDeliveryUnclear
	case turn.ProviderTurnID != "":
		return nil
	case turn.QueueEnd == domain.ConversationQueueEndWithdrawn, turn.State == domain.TurnStateCancelled:
		return reportsvc.ErrDeliveryWithdrawn
	case turn.State == domain.TurnStateFailed, turn.State == domain.TurnStateInterrupted && turn.StartedAt == nil:
		return reportsvc.ErrDeliveryUnclear
	default:
		return nil
	}
}

// wentToChat keeps an older Chat turn from deciding a send that went to a terminal. Neither a terminal nor a repeated Chat send has to name a turn.
func (d reportSemanticDelivery) wentToChat(ctx context.Context, id domain.SessionID, turnID string, sendErr error) bool {
	if sendErr == nil && turnID != "" {
		return true
	}
	rec, ok, err := d.store.GetSession(ctx, id)
	return err == nil && ok && domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat
}

// unusedWakeKey skips the turns of a wake that ended before they were sent. Each names the next key, so every retry finds the same turns.
func (d reportSemanticDelivery) unusedWakeKey(ctx context.Context, id domain.SessionID, key string) (string, error) {
	for range maxUnsentWakes {
		turn, found, err := d.chat.TurnByClientMessageID(ctx, id, key)
		if err != nil {
			return "", err
		}
		if !found || !errors.Is(wakeOutcome(turn), errWakeNeverSent) {
			return key, nil
		}
		key = "delivery:" + uuid.NewSHA1(uuid.NameSpaceOID, []byte(key+turn.ID)).String()
	}
	return "", errors.Errorf("given up after %d unsent turns: %w", maxUnsentWakes, reportsvc.ErrDeliveryUnclear)
}

// Submit sends at most one new turn a call; when that one ends unsent too, the caller's retry delay applies.
func (d reportSemanticDelivery) Submit(ctx context.Context, id domain.SessionID, message, idempotencyKey string) (string, error) {
	if d.sessions == nil {
		return "", reportsvc.ErrReportDeliveryModeUnsupported
	}
	if d.chat != nil && d.wentToChat(ctx, id, "", nil) {
		var err error
		if idempotencyKey, err = d.unusedWakeKey(ctx, id, idempotencyKey); err != nil {
			return "", err
		}
	}
	turnID, err := d.sessions.SendSemantic(ctx, id, message, idempotencyKey)
	// The chat answers a retried wake with its first turn, or refuses its new text, whatever became of that turn.
	if d.chat != nil && d.wentToChat(ctx, id, turnID, err) {
		turn, found, lookupErr := d.recordedTurn(ctx, id, idempotencyKey)
		if lookupErr != nil {
			err = errors.Join(err, lookupErr)
		} else if found {
			outcome := wakeOutcome(turn)
			if outcome == nil {
				return turn.ID, nil
			}
			return "", errors.Errorf("turn %s: %w", turn.State, errors.Join(outcome, err))
		}
	}
	if errors.Is(err, sessionmanager.ErrComposerBusy) || errors.Is(err, sessionmanager.ErrAwaitingDecision) {
		return "", errors.Errorf("%w: %w", reportsvc.ErrOrchestratorBusy, err)
	}
	if errors.Is(err, sessionmanager.ErrPromptSubmissionUnobserved) || (err != nil && strings.Contains(err.Error(), "prompt submission was not observed")) {
		return "", errors.Errorf("%w: %w", reportsvc.ErrUnacknowledgedDelivery, err)
	}
	if errors.Is(err, sessionmanager.ErrSemanticAcceptanceUnsupported) {
		return "", errors.Errorf("%w: %w", reportsvc.ErrReportDeliveryModeUnsupported, err)
	}
	return turnID, err
}

func (d reportSemanticDelivery) Interrupt(ctx context.Context, id domain.SessionID) error {
	if d.store == nil {
		return reportsvc.ErrReportDeliveryModeUnsupported
	}
	rec, ok, err := d.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok {
		return sessionmanager.ErrNotFound
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		if d.sessions == nil {
			return reportsvc.ErrReportDeliveryModeUnsupported
		}
		return d.sessions.InterruptTUI(ctx, id)
	}
	if d.chat == nil {
		return reportsvc.ErrReportDeliveryModeUnsupported
	}
	err = d.chat.InterruptPreservingQueue(ctx, id)
	if errors.Is(err, chatsvc.ErrNoActiveTurn) {
		return nil
	}
	return err
}

func installedAgentHarness(target systeminstall.Target) (string, bool) {
	if target == systeminstall.TargetClaude {
		return "claude-code", true
	}
	if systeminstall.IsAgentTarget(target) {
		return string(target), true
	}
	return "", false
}

// harnessBinaryCache holds agent plugins that cache the executable they resolved.
type harnessBinaryCache interface {
	InvalidateBinaryResolution(harness domain.AgentHarness)
}

// resolverBinaryCache is the plugins an AgentResolver hands out.
type resolverBinaryCache struct{ agents ports.AgentResolver }

func (c resolverBinaryCache) InvalidateBinaryResolution(harness domain.AgentHarness) {
	if agent, ok := c.agents.Agent(harness); ok {
		if invalidator, ok := agent.(ports.AgentBinaryResolutionInvalidator); ok {
			invalidator.InvalidateBinaryResolution()
		}
	}
}

// pluginBinaryCache is one harness's plugin held outside any resolver.
type pluginBinaryCache struct {
	harness domain.AgentHarness
	plugin  ports.AgentBinaryResolutionInvalidator
}

func (c pluginBinaryCache) InvalidateBinaryResolution(harness domain.AgentHarness) {
	if harness == c.harness {
		c.plugin.InvalidateBinaryResolution()
	}
}

// preferredProjectAgent ranks this machine's installed agents from the cached readiness snapshot,
// running display checks first when the agent AO prefers most is not confirmed
// yet or no agent has been found installed. When nothing launchable is installed,
// cached not_installed and unauthorized entries are invalidated first so an agent
// installed or signed in within the display TTL is seen immediately. It returns ""
// when the checks have found no launchable agent installed, so a guess is never saved.
func preferredProjectAgent(agents *agentsvc.Service) func(context.Context) domain.AgentHarness {
	return func(ctx context.Context) domain.AgentHarness {
		if agents == nil {
			return ""
		}
		readiness, err := agents.CachedReadiness(ctx)
		if err != nil {
			return ""
		}
		snapshot := readiness.Agents
		preferred := domain.PreferredInstalledProjectAgent(snapshot)
		noInstalled := preferred == ""
		if domain.PreferredProjectAgentNeedsChecks(snapshot) || noInstalled {
			if noInstalled {
				for _, item := range snapshot {
					if item.Installation.State == domain.AgentInstallationNotInstalled {
						agents.InvalidateAgentInstallation(item.ID)
					} else if item.Installation.State == domain.AgentInstallationInstalled &&
						item.Authentication.State == domain.AgentAuthenticationUnauthorized {
						agents.InvalidateAgentAuthentication(item.ID)
					}
				}
			}
			checkCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			ids := make([]string, len(snapshot))
			for i, agent := range snapshot {
				ids[i] = agent.ID
			}
			checked, err := agents.EnsureReadiness(checkCtx, ids, domain.AgentReadinessPurposeDisplay)
			cancel()
			if err == nil && len(checked.Agents) > 0 {
				snapshot = checked.Agents
			} else if latest, latestErr := agents.CachedReadiness(ctx); latestErr == nil {
				// The checks keep running after the wait ends and record each
				// agent as it finishes, so rank what they found so far.
				snapshot = latest.Agents
			}
		} else if preferred == domain.HarnessOpenCodeV2 {
			for i, item := range snapshot {
				if item.ID != string(preferred) || item.Authentication.Freshness == domain.AgentReadinessFresh {
					continue
				}
				checkCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				checked, err := agents.EnsureAgentReadiness(checkCtx, item.ID, domain.AgentReadinessPurposeDisplay)
				cancel()
				if err == nil {
					snapshot[i] = checked
				}
			}
		}
		return domain.PreferredInstalledProjectAgent(snapshot)
	}
}

// invalidateHarnessBinary makes the harness's executable resolve again
// everywhere. Launches and install verification, the agent service, Chat
// drivers and model discovery each hold their own plugin instances, each
// caching the path it found: missing one leaves it on the binary from before
// the install.
func invalidateHarnessBinary(readiness ports.AgentReadinessProvider, harness string, caches ...harnessBinaryCache) {
	readiness.InvalidateAgentInstallation(harness)
	for _, cache := range caches {
		cache.InvalidateBinaryResolution(domain.AgentHarness(harness))
	}
}

func usagePipelineWatchRoots(roots usagesvc.SourceRoots) []string {
	return []string{
		roots.ClaudeProjects,
		roots.CodexSessions,
		roots.CodexArchived,
		roots.KimiHome,
		roots.PiSessions,
		roots.PiAgentSessions,
		roots.QwenUsage,
		roots.OMPSessions,
		roots.KimchiSessions,
		roots.PrimeAgentSessions,
		roots.GooseSessions,
		roots.OpenCodeData,
		roots.KiloData,
		roots.GrokSessions,
		roots.DeepSeekSessions,
		roots.AgyCLIConversations,
		roots.AgyACPConversations,
	}
}

// newDaemonLogger returns the daemon's slog logger. It writes to stderr so
// supervisors can capture it separately from any structured stdout protocol
// added later, and, from when openFile is called, to $AO_DATA_DIR/daemon.log so
// the log outlives the process that read it. Run opens the file only after it
// holds the data-dir lock (see deferredLogFile).
func newDaemonLogger() (*slog.Logger, func(dataDir string)) {
	file := &deferredLogFile{}
	// The level is debug, as it always was, so support keeps the detail of every
	// readiness check and observer poll; AO_LOG_LEVEL (trace, debug, info, warn,
	// error) overrides it. Routine reads from the desktop app's polls log at
	// trace, below debug: they were most of the lines at rest, and each one is
	// written here twice and copied again by the desktop app.
	log := slog.New(slog.NewTextHandler(teeLogWriter{stderr: os.Stderr, file: file}, &slog.HandlerOptions{
		Level:       logLevelFromEnv(os.Getenv("AO_LOG_LEVEL")),
		ReplaceAttr: nameTraceLevel,
	}))
	return log, func(dataDir string) {
		rotating, err := openRotatingLogFile(filepath.Join(dataDir, daemonLogName), maxDaemonLogBytes)
		if err != nil {
			log.Warn("daemon log file unavailable; logging to stderr only", "error", err)
			return
		}
		file.attach(rotating)
	}
}

// nameTraceLevel writes trace lines as level=TRACE, the name AO_LOG_LEVEL
// takes, where slog would write DEBUG-4.
func nameTraceLevel(groups []string, attr slog.Attr) slog.Attr {
	if len(groups) == 0 && attr.Key == slog.LevelKey {
		if level, ok := attr.Value.Any().(slog.Level); ok && level == httpd.LevelTrace {
			attr.Value = slog.StringValue("TRACE")
		}
	}
	return attr
}

// logLevelFromEnv maps AO_LOG_LEVEL to a slog level; empty or unknown is debug.
func logLevelFromEnv(value string) slog.Level {
	value = strings.TrimSpace(value)
	if strings.EqualFold(value, "trace") {
		return httpd.LevelTrace
	}
	var level slog.Level
	if err := level.UnmarshalText([]byte(value)); err != nil || value == "" {
		return slog.LevelDebug
	}
	return level
}

// dataDirTakeoverWait covers the capped shutdown stages plus one ordinary
// stage of margin. Installer draining can outlast an ordinary shutdown stage.
func dataDirTakeoverWait(shutdownTimeout, installerShutdownTimeout time.Duration) time.Duration {
	return 8*shutdownTimeout + max(shutdownTimeout, installerShutdownTimeout) + 18*time.Second
}

// lockDataDir takes the data-dir lock. When another AO process holds it, as a
// predecessor still shutting down during a takeover does, it logs and waits up
// to wait for that process to exit, then refuses to start. On a file system
// that cannot lock it returns a nil lock (Release is a no-op) and no error.
func lockDataDir(ctx context.Context, dataDir string, wait time.Duration, log *slog.Logger) (*datadirlock.Lock, error) {
	lock, err := datadirlock.Acquire(ctx, dataDir, 0)
	if errors.Is(err, datadirlock.ErrUnsupported) {
		// Some NFS, SMB and FUSE mounts cannot lock files. Start unguarded, as AO
		// did before the lock, rather than refuse to run on them.
		log.Warn("data dir file system cannot lock files; starting without the single-daemon guard", "err", err)
		return nil, nil
	}
	if !errors.Is(err, datadirlock.ErrLocked) {
		return lock, err
	}
	log.Warn("waiting for another AO process to release the data dir", "err", err, "wait", wait)
	start := time.Now()
	lock, err = datadirlock.Acquire(ctx, dataDir, wait)
	if errors.Is(err, datadirlock.ErrLocked) {
		return nil, errors.Errorf("%w; waited %s for it to exit, refusing to start", err, wait)
	}
	if err != nil {
		return nil, err
	}
	log.Info("data dir lock acquired", "waited", time.Since(start).Round(time.Millisecond))
	return lock, nil
}

func stabilizeWorkingDirectory(dataDir string) error {
	if dataDir == "" {
		return errors.Errorf("daemon working directory: data dir is required")
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return errors.Errorf("daemon working directory: create %s: %w", dataDir, err)
	}
	if err := os.Chdir(dataDir); err != nil {
		return errors.Errorf("daemon working directory: chdir %s: %w", dataDir, err)
	}
	return nil
}

// accountUILogin runs an account folder's sign-in through the harness's
// in-app sign-in, so adding an account shows the same link, device code and
// code field as signing the CLI in, instead of a terminal.
type accountUILogin struct{ auth *agentauth.Service }

func (l accountUILogin) StartAccountLogin(ctx context.Context, harness domain.AgentHarness, method, secret string, folder ports.AgentAccountFolder) (string, error) {
	snapshot, err := l.auth.StartAccountLogin(ctx, string(harness), method, secret, folder)
	return snapshot.ID, err
}

func (l accountUILogin) CancelAccountLogin(ctx context.Context, harness domain.AgentHarness, id string) error {
	_, err := l.auth.CancelLogin(ctx, string(harness), id)
	return err
}

// claudeDeviceConfig is the computer's own Claude Code folder and global config.
func claudeDeviceConfig() (home, globalConfig string) {
	if home = strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")); home != "" {
		return home, filepath.Join(home, ".claude.json")
	}
	if dir, err := os.UserHomeDir(); err == nil {
		return filepath.Join(dir, ".claude"), filepath.Join(dir, ".claude.json")
	}
	return "", ""
}

// newAgentAccounts builds the Claude Code, Codex and Antigravity account catalog. Each
// account is a config folder under the state dir; "This computer" is the CLI's
// own folder, which AO never changes the login of.
func newAgentAccounts(cfg config.Config, store *sqlite.Store, codexHome string, codexAccounts ports.CodexAccountClientFactory, log *slog.Logger) *agentaccounts.Service {
	claudeHome, claudeConfig := claudeDeviceConfig()
	claudePlugin := claudecodeagent.New()
	// A saved agy account shares the computer's own agy folder; without it,
	// Prepare refuses to set one up.
	geminiHome, _ := agyagent.GeminiHome(nil)
	providers := []ports.AgentAccountProviderCLI{
		&agentaccount.Claude{
			Binary: claudePlugin.ResolveBinary, DeviceHome: claudeHome, DeviceConfig: claudeConfig,
			// The daemon exports AO's saved keys to itself; the account check
			// must not see one Claude Code's sessions never get.
			DeviceEnv: func(ctx context.Context) map[string]string {
				return claudePlugin.RuntimeCredentialEnv(cfg.DataDir, providerkeys.HoldBack(ctx, nil, cfg.DataDir, "claude-code"))
			},
		},
		&agentaccount.Codex{Binary: codexagent.New().ResolveBinary, Accounts: codexAccounts, DeviceHome: codexHome},
		&agentaccount.Agy{Binary: agyagent.New().ResolveBinary, DeviceHome: geminiHome},
		&agentaccount.Opencode{Binary: func(ctx context.Context) (string, error) {
			return opencode.ResolveBinaryForMajor(ctx, 2)
		}},
		&agentaccount.Grok{Binary: grokagent.New().ResolveBinary},
	}
	accounts := agentaccounts.New(store, providers, filepath.Join(cfg.StateDir, "agent-accounts"), nil, log)
	// A harness on a custom endpoint sends its key, not an account's sign-in.
	accounts.SetCustomEndpoint(func(p domain.AgentAccountProvider) bool {
		for _, agentID := range harnessendpoint.AgentIDs() {
			if provider, ok := domain.AgentAccountProviderFor(domain.AgentHarness(agentID)); ok && provider == p {
				configured, err := harnessendpoint.ForDataDir(cfg.DataDir).Configured(agentID)
				return err == nil && configured
			}
		}
		return false
	})
	// An account's API key is checked with its provider before it is saved.
	accounts.SetKeyCheck(func(ctx context.Context, p domain.AgentAccountProvider, key string) error {
		name := map[domain.AgentAccountProvider]string{domain.AgentAccountProviderClaude: "ANTHROPIC_API_KEY", domain.AgentAccountProviderCodex: "OPENAI_API_KEY"}[p]
		if name == "" {
			return ports.ErrAgentAccountProviderMismatch
		}
		result, err := providerkeys.Check(ctx, name, key)
		switch {
		case err != nil:
			return err
		case result.Status == providerkeys.CheckValid:
			return nil
		case result.Status == providerkeys.CheckInvalid:
			return ports.ErrAgentAccountKeyRejected
		default:
			return errors.Errorf("%s check: %s", name, result.Status)
		}
	})
	return accounts
}

// claudeModelGate marks Claude models the installed Claude Code is too old to
// use. Other agents' catalogs pass through unchanged.
func claudeModelGate(ctx context.Context, agentID string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	if agentID != string(domain.HarnessClaudeCode) {
		return catalog
	}
	binary := catalog.Metadata["binary"]
	if binary == "" {
		resolved, err := claudecodeagent.New().ResolveBinary(ctx)
		if err != nil {
			return catalog
		}
		binary = resolved
	}
	return claudecodeagent.GateModelCatalog(ctx, binary, catalog)
}

type aoMCPDeps struct {
	getSession   func(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	sideByHostID func(hostID string) (domain.SideConversation, bool)
	scriptsOn    func(ctx context.Context) bool
	backgroundCI func(ctx context.Context) bool
	v2           func(ctx context.Context) bool
}

func newAOMCPService(cfg config.Config, buildVersion string, deps aoMCPDeps) *mcpserver.HTTPService {
	buildConfig := func(lookupCtx context.Context, callerID string, lookupID domain.SessionID, sideConversationID string) (mcpserver.SessionConfig, bool) {
		if deps.getSession == nil {
			return mcpserver.SessionConfig{}, false
		}
		rec, ok, err := deps.getSession(lookupCtx, lookupID)
		if err != nil || !ok {
			return mcpserver.SessionConfig{}, false
		}
		return mcpserver.SessionConfig{
			SessionID:          callerID,
			SideConversationID: sideConversationID,
			BrowserScriptsOff:  deps.scriptsOn != nil && !deps.scriptsOn(lookupCtx),
			BackgroundCI:       deps.backgroundCI != nil && deps.backgroundCI(lookupCtx),
			QuickReplies:       rec.Kind == domain.KindOrchestrator && deps.v2 != nil && deps.v2(lookupCtx),
			DataDir:            cfg.DataDir,
			RunFile:            cfg.RunFilePath,
			WorkspacePath:      rec.Metadata.WorkspacePath,
			AgentBrowserURL:    cfg.AgentBrowserURL,
		}, true
	}
	return mcpserver.NewHTTPService(mcpserver.HTTPServiceOptions{
		BaseURL:         fmt.Sprintf("http://%s:%d", config.LoopbackHost, cfg.Port),
		DataDir:         cfg.DataDir,
		RunFile:         cfg.RunFilePath,
		AgentBrowserURL: cfg.AgentBrowserURL,
		Version:         buildVersion,
		SessionLookup: func(lookupCtx context.Context, sessionID string) (mcpserver.SessionConfig, bool) {
			return buildConfig(lookupCtx, sessionID, domain.SessionID(sessionID), "")
		},
		SideLookup: func(lookupCtx context.Context, hostID string) (mcpserver.SessionConfig, bool) {
			if deps.sideByHostID == nil {
				return mcpserver.SessionConfig{}, false
			}
			side, ok := deps.sideByHostID(hostID)
			if !ok {
				return mcpserver.SessionConfig{}, false
			}
			return buildConfig(lookupCtx, hostID, side.SessionID, side.ID)
		},
	})
}

func aoMCPServerConfig(endpoint string, headers map[string]string, ok bool) (ports.ChatMCPServerConfig, bool) {
	if !ok {
		return ports.ChatMCPServerConfig{}, false
	}
	return ports.ChatMCPServerConfig{
		Name:    "ao",
		Type:    "http",
		URL:     endpoint,
		Headers: headers,
	}, true
}

// The composer draft route reaches the Chat service through this wrapper.
var _ interface {
	SetComposerDraft(domain.SessionID, bool)
} = sessionConversationService{}

// The routines controller finds the pause route's service by its interface.
var _ controllers.RoutinePauser = (*projectsvc.Service)(nil)

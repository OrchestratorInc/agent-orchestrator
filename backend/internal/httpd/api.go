package httpd

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/artifactsnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/canvas"
	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/clienttz"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/presence"
	"github.com/aoagents/agent-orchestrator/backend/internal/receivedskills"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/codexplugins"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/devicetest"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/dictation"
	prsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/pr"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	reviewsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/review"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// APIDeps bundles every service the API layer's controllers depend on.
type APIDeps struct {
	// OrchestratorMode is the app's orchestrator mode; in V2 worker sessions cannot run orchestrator-only commands. Nil means V1.
	OrchestratorMode func(context.Context) domain.OrchestratorMode
	// LoadOrchestratorMode is OrchestratorMode with its read error, for checks that must fail closed. Nil falls back to OrchestratorMode.
	LoadOrchestratorMode func(context.Context) (domain.OrchestratorMode, error)
	// SessionForks serves the experimental fork routes. Nil refuses them.
	SessionForks controllers.SessionForkService
	UsageFlush   func(context.Context)
	// SessionStateCounts is the live-session display-status breakdown added to
	// the daily heartbeats. Nil omits it.
	SessionStateCounts func(context.Context) map[string]any
	// SessionStatesQuit sends ao.sessions.state_snapshot and the open
	// ao.sessions.state_rollup for a desktop quit, or for a close to the menu
	// bar when hidden is true. Nil sends nothing.
	SessionStatesQuit func(ctx context.Context, method string, hidden bool)
	ActiveWorkers     func(context.Context) ([]string, error)
	Awake             controllers.AwakeService
	Agents            controllers.AgentCatalog
	CodexAccounts     controllers.CodexAccountService
	AgentAccounts     controllers.AgentAccountService
	Projects          projectsvc.Manager
	Sessions          controllers.SessionService
	SessionMoves      controllers.SessionMover
	ArtifactVersions  controllers.ArtifactVersionService
	// ShareLinks is the session service's record of published artifact links.
	ShareLinks         *sessionartifacts.ShareLinks
	Automations        controllers.AutomationService
	DesktopWorkspaces  controllers.DesktopWorkspaceService
	Activity           controllers.ActivityRecorder
	PRRefresh          controllers.PRRefresher
	CreatedPRs         controllers.CreatedPRClaimer
	NativeSessions     ports.AgentNativeSessionResolver
	TerminalReplies    ports.AgentResolver // Stop replies from native history; nil disables
	UsageHooks         controllers.UsageHookRecorder
	UsageSummary       controllers.UsageSummaryService
	UsageReport        controllers.UsageReportService
	UsageLimitHistory  controllers.UsageLimitHistoryService
	UsageLimitSetting  controllers.UsageLimitHistorySetting
	UsagePrices        controllers.UsagePriceService
	SessionMemory      controllers.SessionMemoryService
	SessionSteps       controllers.SessionStepsReader
	LatestMessages     controllers.SessionLatestMessageReader // chat rows' latest transcript line; optional
	SessionReads       controllers.SessionReadStateStore      // reply and read positions; optional
	Notify             func(context.Context, ports.NotificationIntent) error
	CloudAccess        controllers.CloudAccessStore
	PRs                prsvc.ActionManager
	Reviews            reviewsvc.Manager
	AutoReview         controllers.AutoReviewInspector
	Notifications      controllers.NotificationService
	Reports            controllers.ReportService
	FollowUps          controllers.FollowUpService
	SlackSends         controllers.SlackSendService
	NeedsYou           controllers.NeedsYouService
	Routines           controllers.RoutineStatusService
	SessionFolders     controllers.SessionFolderService
	NotificationStream controllers.NotificationStream
	Push               controllers.PushRegistry
	// Attention records whether the person is at a desktop app; nil answers 501.
	Attention      controllers.AttentionReporter
	Webhook        controllers.WebhookService
	Import         controllers.ImportService
	SessionImport  controllers.SessionImportService
	Directories    controllers.DirectoryBrowserService
	ShellTerminals controllers.ShellTerminalService
	RepoSetup      controllers.RepoSetupService
	Connectors     controllers.ConnectorService
	// AOMCP serves Orchestrator's built-in MCP tools over loopback Streamable HTTP.
	AOMCP AOMCPHandler
	// Conversations is nil until a Chat driver is wired; the controller then
	// answers 501 rather than panicking, matching the other optional surfaces.
	Conversations controllers.ConversationService
	SideArtifacts controllers.SideArtifactOwner
	BotMentions   controllers.BotMentioner
	// ConversationSearch is the chat full-text index; nil answers 501.
	ConversationSearch controllers.ConversationSearch
	// TaskStatus evaluates GET /sessions/{id}/task; nil answers 501.
	TaskStatus controllers.TaskStatusFunc
	// Settings is the daemon-owned preference surface.
	Settings controllers.SettingsService
	// ClaudeInChrome reports the Claude in Chrome settings page; nil answers 501.
	ClaudeInChrome controllers.ClaudeInChromeStatusSource
	DevImport      controllers.DevImportService
	CDC            cdc.Source
	Events         cdcSubscriber
	TaskChanges    taskSubscription
	ChatDeltas     chatDeltaSubscription
	Telemetry      ports.EventSink
	// ScriptsAvailable reports whether the desktop can run browser scripts.
	ScriptsAvailable func() bool
	// TelemetryIdentity is the live telemetry identity, served to the phone by
	// GET /api/v1/telemetry/identity and updated by the desktop over loopback.
	TelemetryIdentity ports.TelemetryIdentityStore
	LifetimeSessions  func(context.Context) (int64, error)
	// LifetimeWork counts worker and standalone sessions ever started.
	LifetimeWork func(context.Context) (int64, error)
	// DaemonVersion is this daemon's release, reported to a paired phone.
	DaemonVersion string
	Mobile        *controllers.MobileController
	BrowserLive   *BrowserLiveHub
	Browser       controllers.BrowserService
	BrowserChrome controllers.BrowserChromeService
	// Panes relays split-pane requests from agents to the desktop window.
	Panes controllers.PaneService
	// CloudSuggestions relays cloud suggestions between agents and the desktop app.
	CloudSuggestions controllers.CloudSuggestionService
	// PaneTerminals lets an agent type into and read its session's shell terminals.
	PaneTerminals controllers.PaneTerminalService
	// DeviceTestRunner serves device test dispatch from Cloud sessions; nil answers 501.
	DeviceTestRunner *devicetest.Runner
	// Devices serves simulators and emulators to sessions; nil answers 501.
	Devices controllers.DeviceService
	Storage                  controllers.StorageService
	PreviewServer            controllers.ManagedPreviewServer
	SessionCapabilities      controllers.SessionCapabilityValidator
	ShellPreviewCapabilities controllers.ShellPreviewCapabilityValidator
	SystemChecks             controllers.SystemChecker
	// HostID is this machine's stable, machine-bound identity, served by the
	// unauthenticated GET /api/v1/identity probe so a phone can confirm which
	// machine answered before presenting a credential.
	HostID string
	// Endpoints reports how this daemon can currently be reached, for the
	// phone's endpoint-refresh route.
	Endpoints  controllers.EndpointSource
	HostUpdate controllers.HostUpdater
	Installer  controllers.Installer
	Dictation  *dictation.Service
	// ComputerUse is the Cua Driver integration behind Settings and the computer-use tools.
	ComputerUse controllers.ComputerUse
	AgentAuth   controllers.AgentAuthService
	AgentMCP    controllers.AgentMCPService
	// CodexPlugins installs Codex plugins and manages their marketplaces.
	CodexPlugins controllers.CodexPluginsService
	// GitHub is the local GitHub PAT + repos surface.
	GitHub controllers.GitHubPATService
	// GitHubRepos resolves a github.com repository URL for GET
	// /github/repository; nil leaves that route reporting nothing.
	GitHubRepos ports.GitHubRepositoryResolver
	// LinkPreview unfurls external URLs for the renderer's hover cards; nil
	// leaves the route answering 501.
	LinkPreview controllers.LinkPreviewService
	// PRPreview reads any GitHub pull request a chat links to; nil leaves
	// the route answering 501.
	PRPreview controllers.PRPreviewService
	// SessionSearch answers the ranked search over past sessions. Nil leaves
	// the route answering 501; the index itself is built by the daemon.
	SessionSearch controllers.SessionSearchService

	// Presence tracks which mobile devices are currently running the app.
	// Nil disables presence tracking (the roster then reports every device offline).
	Presence *presence.Tracker
	// ClientTimeZone records the time zone the desktop app reports, which
	// agent prompts prefer over this daemon's own. Nil disables recording.
	ClientTimeZone *clienttz.Recorder

	// DeviceRoster and DeviceLive back the desktop-only mobile device roster.
	DeviceRoster controllers.DeviceRoster
	DeviceLive   controllers.LiveSet
	// DeviceAccess adds device tokens and the account to the device list. Nil skips them.
	DeviceAccess controllers.DeviceAccess
	// AccessDevices links push registrations to device tokens.
	AccessDevices *mobilebridge.AccessDevices
	// Access holds the agent tokens and their grants. Nil accepts none.
	Access *access.Registry
}

// normalizeAPIDeps closes the Presence/DeviceLive duplication trap structurally.
// Liveness enters APIDeps twice — Presence drives the heartbeat middleware that
// touches it, DeviceLive is what the device roster reads — and nothing enforces
// they stay the same tracker. If a future edit set Presence but left DeviceLive
// nil (or re-split them), the roster would silently and permanently report
// every device offline: no error, no log, no test failure short of a live
// phone. Defaulting DeviceLive to Presence here, at the one place APIDeps is
// consumed to build the API, makes that trap unreachable rather than merely
// currently avoided by careful call-site wiring.
//
// A nil Presence on its own is not an error: the roster must keep listing and
// managing devices with every device simply reporting offline (see
// MobileDevicesController.List's own nil-Presence fallback) — that decision
// stands. What IS a real mis-wiring is a live DeviceRoster with no liveness
// source at all after the fallback above; that gets exactly one startup
// warning, because a silent-forever-offline roster is precisely what a
// startup log is for.
func normalizeAPIDeps(deps APIDeps, log *slog.Logger) APIDeps {
	if deps.DeviceLive == nil && deps.Presence != nil {
		deps.DeviceLive = deps.Presence
	}
	if deps.DeviceRoster != nil && deps.DeviceLive == nil {
		log.Warn("mobile device roster has no liveness tracker wired; every device will report offline")
	}
	return deps
}

// AOMCPHandler serves Orchestrator's built-in MCP tools over loopback Streamable HTTP.
type AOMCPHandler interface {
	ServeSession(w http.ResponseWriter, r *http.Request, sessionID string)
	ServeSide(w http.ResponseWriter, r *http.Request, hostID string)
}

// API owns one controller per resource and is the single Register call the
// router invokes to mount the /api/v1 surface.
type API struct {
	cfg           config.Config
	deps          APIDeps
	agents        *controllers.AgentsController
	codexAccounts *controllers.CodexAccountsController
	agentAccounts *controllers.AgentAccountsController
	projects      *controllers.ProjectsController
	sessions      *controllers.SessionsController
	cloudAccess   *controllers.CloudAccessController
	sessionForks  *controllers.SessionForksController
	automations   *controllers.AutomationsController
	desktop       *controllers.DesktopWorkspaceController
	usage         *controllers.UsageController
	prs           *controllers.PRsController
	reviews       *controllers.ReviewsController
	notifications *controllers.NotificationsController
	reports       *controllers.ReportsController
	followUps     *controllers.FollowUpsController
	slackSends    *controllers.SlackSendsController
	needsYou      *controllers.NeedsYouController
	routines      *controllers.RoutinesController
	folders       *controllers.SessionFoldersController
	push          *controllers.PushController
	webhook       *controllers.WebhookController
	attention     *controllers.AttentionController
	imports       *controllers.ImportController
	sessionImport *controllers.SessionImportController
	sessionMoves  *controllers.SessionMovesController
	fs            *controllers.FSController
	shellTerms    *controllers.ShellTerminalsController
	repoSetup     *controllers.RepoSetupController
	connectors    *controllers.ConnectorsController
	conversations *controllers.ConversationsController
	settings      *controllers.SettingsController
	received      *controllers.ReceivedSkillsController
	dev           *controllers.DevController
	devices       *controllers.DevicesController
	deviceTests   *controllers.DeviceTestsController
	storage       *controllers.StorageController
	browser       *controllers.BrowserController
	panes         *controllers.PanesController
	cloudSuggest  *controllers.CloudSuggestionsController
	system        *controllers.SystemController
	identity      *controllers.IdentityController
	endpoints     *controllers.EndpointsController
	hostUpdate    *controllers.HostUpdateController
	telemetryID   *controllers.TelemetryIdentityController
	systemInstall *controllers.SystemInstallController
	dictation     *controllers.DictationController
	computerUse   *controllers.ComputerUseController
	agentAuth     *controllers.AgentAuthController
	agentMCP      *controllers.AgentMCPController
	codexPlugins  *controllers.CodexPluginsController
	linkPreview   *controllers.LinkPreviewController
	prPreview     *controllers.PRPreviewController
	sessionSearch *controllers.SessionSearchController
	github        *controllers.GitHubController
	access        *controllers.AccessController
	events        *EventsController
}

// newAPIWithLogger carries the daemon logger to controllers that emit service
// errors, so their logs use the same configured handler as the rest of HTTP.
func newAPIWithLogger(cfg config.Config, deps APIDeps, log *slog.Logger) *API {
	api := newAPIControllers(cfg, deps, log)
	// The event stream pushes chat rows built by the conversation page's own read.
	api.events.ChatPages = api.conversations
	return api
}

func newAPIControllers(cfg config.Config, deps APIDeps, log *slog.Logger) *API {
	return &API{
		cfg:  cfg,
		deps: deps,
		agents: &controllers.AgentsController{
			Catalog:  deps.Agents,
			Projects: deps.Projects,
		},
		codexAccounts: &controllers.CodexAccountsController{Svc: deps.CodexAccounts},
		agentAccounts: newAgentAccountsController(deps),
		projects: &controllers.ProjectsController{
			Mgr: deps.Projects,
		},
		sessionForks: &controllers.SessionForksController{Svc: deps.SessionForks, HostID: deps.HostID},
		sessions: &controllers.SessionsController{
			Svc:                      deps.Sessions,
			Projects:                 deps.Projects,
			Activity:                 deps.Activity,
			PRRefresh:                deps.PRRefresh,
			CreatedPRs:               deps.CreatedPRs,
			NativeSessions:           deps.NativeSessions,
			TerminalReplies:          deps.TerminalReplies,
			DataDir:                  cfg.DataDir,
			Usage:                    deps.UsageHooks,
			Attachments:              attachmentstore.New(cfg.DataDir),
			PreviewServer:            deps.PreviewServer,
			Capabilities:             deps.SessionCapabilities,
			ArtifactVersions:         deps.ArtifactVersions,
			SideChats:                deps.SideArtifacts,
			Canvas:                   canvas.NewStore(cfg.DataDir),
			Snapshots:                artifactSnapshots(cfg.DataDir),
			ShareLinks:               deps.ShareLinks,
			ShellPreviewCapabilities: deps.ShellPreviewCapabilities,
			AgentBrowser:             agentBrowserURL(cfg.AgentBrowserURL),
			AgentBrowserToken:        cfg.AgentBrowserToken,
			HostID:                   deps.HostID,
			LatestMessages:           deps.LatestMessages,
			ReadStates:               deps.SessionReads,
			Notify:                   deps.Notify,
			CloudAccess:              deps.CloudAccess,
		},
		cloudAccess:   &controllers.CloudAccessController{Store: deps.CloudAccess},
		automations:   &controllers.AutomationsController{Svc: deps.Automations, Webhook: deps.Webhook},
		desktop:       &controllers.DesktopWorkspaceController{Svc: deps.DesktopWorkspaces},
		usage:         &controllers.UsageController{Svc: deps.UsageSummary, Log: loggerOrDefault(log), Memory: deps.SessionMemory, Steps: deps.SessionSteps, Pressure: memoryPressure(deps.SessionMemory), Report: deps.UsageReport, LimitHistory: deps.UsageLimitHistory, LimitHistorySetting: deps.UsageLimitSetting, Prices: deps.UsagePrices},
		prs:           &controllers.PRsController{Svc: deps.PRs},
		reviews:       &controllers.ReviewsController{Svc: deps.Reviews, AutoReview: deps.AutoReview},
		notifications: &controllers.NotificationsController{Svc: deps.Notifications, Stream: deps.NotificationStream},
		reports:       &controllers.ReportsController{Svc: deps.Reports},
		followUps:     &controllers.FollowUpsController{Svc: deps.FollowUps},
		slackSends:    &controllers.SlackSendsController{Svc: deps.SlackSends},
		needsYou:      &controllers.NeedsYouController{Svc: deps.NeedsYou},
		routines:      &controllers.RoutinesController{Svc: deps.Routines, Pauser: routinePauser(deps.Projects)},
		folders:       &controllers.SessionFoldersController{Svc: deps.SessionFolders},
		push:          &controllers.PushController{Registry: deps.Push, Devices: deps.AccessDevices},
		webhook:       &controllers.WebhookController{Svc: deps.Webhook, Owners: sessionOwners(deps.Sessions)},
		attention:     &controllers.AttentionController{Tracker: deps.Attention},
		imports:       &controllers.ImportController{Svc: deps.Import},
		sessionImport: &controllers.SessionImportController{Svc: deps.SessionImport},
		sessionMoves:  &controllers.SessionMovesController{Svc: deps.SessionMoves, HostID: deps.HostID},
		fs:            &controllers.FSController{Svc: deps.Directories},
		shellTerms:    &controllers.ShellTerminalsController{Svc: deps.ShellTerminals},
		repoSetup:     &controllers.RepoSetupController{Svc: deps.RepoSetup},
		connectors:    &controllers.ConnectorsController{Svc: deps.Connectors},
		conversations: &controllers.ConversationsController{Svc: deps.Conversations, BotMentions: deps.BotMentions, Renders: attachmentstore.New(cfg.DataDir), Search: deps.ConversationSearch, UserMessages: userMessageRecorder(deps.Sessions), Models: deps.Agents, Tasks: deps.TaskStatus},
		settings:      &controllers.SettingsController{Svc: deps.Settings, ClaudeInChrome: deps.ClaudeInChrome, DataDir: cfg.DataDir, Orchestrators: orchestratorModeMarker(deps.Sessions), BrowserScriptsAvailable: deps.ScriptsAvailable},
		received:      &controllers.ReceivedSkillsController{Store: receivedskills.NewStore(cfg.DataDir)},
		access:        &controllers.AccessController{Registry: deps.Access},
		dev:           &controllers.DevController{Import: deps.DevImport},
		browser:       &controllers.BrowserController{Svc: deps.Browser, Chrome: deps.BrowserChrome, ActionBudget: max(cfg.RequestTimeout, browserActionBudget)},
		devices:       &controllers.DevicesController{Svc: deps.Devices, Sessions: deps.Sessions, Capabilities: deps.SessionCapabilities},
		deviceTests:   &controllers.DeviceTestsController{Runner: deps.DeviceTestRunner},
		storage:       &controllers.StorageController{Svc: deps.Storage},
		panes:         &controllers.PanesController{Svc: deps.Panes, Terminals: deps.PaneTerminals, Sessions: deps.Sessions, Capabilities: deps.SessionCapabilities},
		cloudSuggest:  &controllers.CloudSuggestionsController{Svc: deps.CloudSuggestions, Sessions: deps.Sessions, Capabilities: deps.SessionCapabilities},
		system:        &controllers.SystemController{Checks: deps.SystemChecks},
		identity:      &controllers.IdentityController{HostID: deps.HostID},
		endpoints:     &controllers.EndpointsController{Source: deps.Endpoints},
		hostUpdate:    &controllers.HostUpdateController{Updater: deps.HostUpdate},
		telemetryID:   &controllers.TelemetryIdentityController{Source: deps.TelemetryIdentity, LifetimeSessions: deps.LifetimeSessions, LifetimeWork: deps.LifetimeWork, DaemonVersion: deps.DaemonVersion, LocalOnly: cfg.LocalOnly},
		systemInstall: &controllers.SystemInstallController{Installer: deps.Installer},
		dictation:     &controllers.DictationController{Svc: deps.Dictation},
		computerUse:   &controllers.ComputerUseController{Svc: deps.ComputerUse, DeviceName: accessDeviceName(deps.AccessDevices)},
		agentAuth:     &controllers.AgentAuthController{Svc: deps.AgentAuth},
		agentMCP:      &controllers.AgentMCPController{Svc: deps.AgentMCP},
		codexPlugins:  &controllers.CodexPluginsController{Svc: deps.CodexPlugins},
		linkPreview:   &controllers.LinkPreviewController{Svc: deps.LinkPreview},
		prPreview:     &controllers.PRPreviewController{Svc: deps.PRPreview},
		sessionSearch: &controllers.SessionSearchController{Svc: deps.SessionSearch},
		github:        &controllers.GitHubController{Svc: deps.GitHub, Repos: deps.GitHubRepos},
		events:        &EventsController{Source: deps.CDC, Live: deps.Events, TaskChanges: deps.TaskChanges, CredentialRevoked: accessDeviceRevoked(deps.AccessDevices), ChatDeltas: deps.ChatDeltas},
	}
}

const attachmentUploadHeader = "X-AO-Attachment-Upload"

// Covers Chrome mode's 120s first-use session consent prompt plus command execution.
const browserActionBudget = 3 * time.Minute

// Adds the 6 minutes a browser_run may wait while a person has the browser
// (PERSON_CONTROL_WAIT_MS in the desktop app), under the MCP client's
// 10-minute limit. Other actions keep browserActionBudget.
const browserCommandBudget = browserActionBudget + 6*time.Minute

// moveCaptureRoute reports a move route that reads a session's whole worktree,
// fetches origin or waits for a clone, any of which can outlast the request budget.
// move/targets fetches origin once for each project with the repository.
func moveCaptureRoute(req *http.Request) bool {
	switch chi.RouteContext(req.Context()).RoutePattern() {
	case "/api/v1/sessions/{sessionId}/move/export", "/api/v1/sessions/{sessionId}/move/preview", "/api/v1/sessions/{sessionId}/move/transcript",
		"/api/v1/sessions/move/targets", "/api/v1/sessions/move/clone":
		return true
	}
	return false
}

// setupRoute reports a request that may run the project's Setup steps.
func setupRoute(req *http.Request) bool {
	if req.Method != http.MethodPost {
		return false
	}
	switch chi.RouteContext(req.Context()).RoutePattern() {
	case "/api/v1/sessions", "/api/v1/cloud-spawns", "/api/v1/orchestrators", "/api/v1/sessions/{sessionId}/restore",
		// The first open of an imported chat runs Setup in its new workspace.
		"/api/v1/sessions/{sessionId}/resume-agent",
		// A fork spawns a session, whose Setup runs in its new worktree.
		"/api/v1/sessions/{sessionId}/fork",
		// A session moved from AO Cloud is spawned, which runs Setup.
		"/api/v1/sessions/move/import":
		return true
	}
	return false
}

// setupRequestBudget is the base budget of a Setup route before its Setup
// steps extend it. A cold spawn fetches the default branch, creates a worktree
// and starts the agent inside one request, which can outlast the general
// REST timeout on a slow machine or a large repository.
// A var only so tests can shorten it.
var setupRequestBudget = 120 * time.Second

// serveWithSetupBudget serves a Setup route under budget, like
// middleware.Timeout, except that the operation may extend the deadline
// (ports.ExtendSpawnRequestBudget) once it knows its Setup steps.
func serveWithSetupBudget(next http.Handler, w http.ResponseWriter, req *http.Request, budget time.Duration) {
	ctx, timedOut, release := ports.NewSpawnRequestContext(req.Context(), budget)
	defer release()
	next.ServeHTTP(w, req.WithContext(ctx))
	if timedOut() {
		w.WriteHeader(http.StatusGatewayTimeout)
	}
}

// Register mounts the bounded /api/v1 REST surface. Long-lived surfaces such
// as muxed terminal streams stay outside this timeout group.
func (a *API) Register(root chi.Router) {
	a.connectors.RegisterRoot(root)
	root.HandleFunc("/mcp/s/{sessionId}/ao", func(w http.ResponseWriter, r *http.Request) {
		if a.deps.AOMCP == nil {
			http.NotFound(w, r)
			return
		}
		sessionID := chi.URLParam(r, "sessionId")
		if r.URL.RawPath != "" {
			if unescaped, err := url.PathUnescape(sessionID); err == nil {
				sessionID = unescaped
			}
		}
		a.deps.AOMCP.ServeSession(w, r, sessionID)
	})
	root.HandleFunc("/mcp/side/{hostId}/ao", func(w http.ResponseWriter, r *http.Request) {
		if a.deps.AOMCP == nil {
			http.NotFound(w, r)
			return
		}
		hostID := chi.URLParam(r, "hostId")
		if r.URL.RawPath != "" {
			if unescaped, err := url.PathUnescape(hostID); err == nil {
				hostID = unescaped
			}
		}
		a.deps.AOMCP.ServeSide(w, r, hostID)
	})
	timeout := a.cfg.RequestTimeout
	if timeout <= 0 {
		timeout = config.DefaultRequestTimeout
	}
	root.Route("/api/v1", func(r chi.Router) {
		// Serve the OpenAPI document from the same origin as the routes it describes.
		r.Get("/openapi.yaml", apispec.ServeYAML)

		r.Group(func(r chi.Router) {
			// Large base64 bodies can spend longer than the ordinary REST budget
			// uploading over a phone connection. Only attachment-bearing requests
			// opt in; ordinary calls to the same routes keep the configured timeout.
			r.Use(func(next http.Handler) http.Handler {
				ordinary := middleware.Timeout(timeout)(next)
				upload := middleware.Timeout(max(timeout, 10*time.Minute))(next)
				clone := middleware.Timeout(max(timeout, 30*time.Minute))(next)
				computerUse := middleware.Timeout(max(timeout, 2*time.Minute))(next)
				question := middleware.Timeout(max(timeout, 2*time.Minute))(next)
				stackMerge := middleware.Timeout(max(timeout, 3*time.Minute))(next)
				connectorTest := middleware.Timeout(max(timeout, 2*time.Minute))(next)
				browserAction := middleware.Timeout(max(timeout, browserActionBudget))(next)
				browserCommand := middleware.Timeout(max(timeout, browserCommandBudget))(next)
				deviceCommand := middleware.Timeout(max(timeout, deviceCommandBudget))(next)
				storageDelete := middleware.Timeout(max(timeout, controllers.StorageDeleteBudget))(next)
				codexPlugin := middleware.Timeout(max(timeout, codexplugins.RequestBudget))(next)
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					// A clone downloads the whole repository inside the request,
					// which takes minutes for a large repository.
					if pattern := chi.RouteContext(req.Context()).RoutePattern(); pattern == "/api/v1/projects/clone" ||
						pattern == "/api/v1/projects/clone/prepare" || pattern == "/api/v1/projects/clone/prepare/stream" ||
						// Setting up a repo pushes the whole folder to GitHub.
						pattern == "/api/v1/repo-setup/apply" || pattern == "/api/v1/repo-setup/apply/stream" {
						clone.ServeHTTP(w, req)
						return
					}
					// Moving a session pushes, fetches, copies its conversation and
					// starts the agent inside one request.
					if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/sessions/transfer/receive" {
						serveWithSetupBudget(next, w, req, max(timeout, 10*time.Minute))
						return
					}
					if transferRoute(req) {
						upload.ServeHTTP(w, req)
						return
					}
					// A run_steps batch may run for the driver's full 60 s before
					// its step report and closing window read, and an action is
					// followed by its own read: either outlasts the REST budget.
					if pattern := chi.RouteContext(req.Context()).RoutePattern(); pattern == "/api/v1/computer-use/call" ||
						pattern == "/api/v1/remote-computer-use/call" {
						computerUse.ServeHTTP(w, req)
						return
					}
					if pattern := chi.RouteContext(req.Context()).RoutePattern(); pattern == "/api/v1/connectors/{connectorId}/test" || pattern == "/api/v1/connectors/{connectorId}/connect" ||
						pattern == "/api/v1/connectors/{connectorId}/connect/finish" {
						connectorTest.ServeHTTP(w, req)
						return
					}
					// A stack merge waits up to two minutes for the provider to land
					// it (stackMergeWait in the GitHub adapter), after the layers'
					// own readiness reads.
					if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/browser/commands" {
						browserCommand.ServeHTTP(w, req)
						return
					}
					if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/browser/remote-commands" {
						browserAction.ServeHTTP(w, req)
						return
					}
					if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/sessions/{sessionId}/conversation/questions" {
						question.ServeHTTP(w, req)
						return
					}
					if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/prs/{id}/stack/merge" {
						stackMerge.ServeHTTP(w, req)
						return
					}
					// A spawn, an orchestrator start or a restore runs the project's
					// Setup inside the request, and a Setup step may take far longer
					// than one REST request: the operation extends this budget by its
					// Setup steps' limits once it knows its project.
					if setupRoute(req) {
						budget := max(timeout, setupRequestBudget)
						// Resuming an agent reads its whole native history, which takes
						// over a minute for a large imported Codex thread. A move from
						// AO Cloud fetches its branch from origin before the spawn.
						if attachmentUploadRoute(req) ||
							chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/sessions/{sessionId}/resume-agent" {
							budget = max(timeout, 10*time.Minute)
						}
						if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/sessions/move/import" {
							budget = max(timeout, 30*time.Minute)
						}
						if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/sessions/{sessionId}/resume-agent" {
							budget = max(budget, 3*ports.ChatStartLimit+time.Minute)
						}
						serveWithSetupBudget(next, w, req, budget)
						return
					}
					// Git ends itself when origin goes quiet; this only bounds a slow connection.
					if moveCaptureRoute(req) {
						clone.ServeHTTP(w, req)
						return
					}
					// An import scan reads every local history. Preparing an artifact
					// snapshot copies and hashes a file of up to 2 GiB within the request.
					if attachmentUploadRoute(req) || sessionImportRoute(req) || artifactSnapshotWorkRoute(req) ||
						chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/received-skills/{device}/{folder}" {
						upload.ServeHTTP(w, req)
						return
					}
					if chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/storage/delete" {
						storageDelete.ServeHTTP(w, req)
						return
					}
					// Installing a large build, launching through a cold driver, or
					// shutting a device down outlasts one REST request; cutting the
					// request off would kill an install halfway.
					if deviceCommandRoute(req) {
						deviceCommand.ServeHTTP(w, req)
						return
					}
					// Codex reads OpenAI's whole plugin catalog, and adding or
					// updating a marketplace clones a Git repository.
					if codexPluginRoute(req) {
						codexPlugin.ServeHTTP(w, req)
						return
					}
					// A managed preview carries the dev server's HMR socket and event
					// streams, and the agent browser its stream socket: both stay open
					// as long as the page does. A file upload streams to disk for as
					// long as its bytes keep coming; the handler ends one that stalls.
					// A served file streams for as long as its player keeps reading.
					if pattern := chi.RouteContext(req.Context()).RoutePattern(); pattern == "/api/v1/sessions/{sessionId}/preview/app/*" ||
						pattern == "/api/v1/sessions/{sessionId}/agent-browser/*" ||
						pattern == "/api/v1/attachment-uploads" ||
						pattern == "/api/v1/sessions/{sessionId}/preview/files/*" ||
						pattern == "/api/v1/sessions/{sessionId}/preview/artifacts/*" ||
						pattern == "/api/v1/sessions/{sessionId}/artifact-files/*" ||
						pattern == "/api/v1/sessions/{sessionId}/media/{mediaId}" ||
						pattern == "/api/v1/sessions/{sessionId}/device/hub/*" ||
						pattern == "/api/v1/sessions/{sessionId}/device/open" {
						next.ServeHTTP(w, req)
						return
					}
					ordinary.ServeHTTP(w, req)
				})
			})
			r.Use(presenceMiddleware(a.deps.Presence))
			r.Use(clientTimeZoneMiddleware(a.deps.ClientTimeZone))
			a.agents.Register(r)
			a.codexAccounts.Register(r)
			a.agentAccounts.Register(r)
			a.projects.Register(r)
			a.sessions.Register(r)
			a.cloudAccess.Register(r)
			a.sessionForks.Register(r)
			a.automations.Register(r)
			a.desktop.Register(r)
			a.usage.Register(r)
			a.prs.Register(r)
			a.reviews.Register(r)
			a.notifications.Register(r)
			a.reports.Register(r)
			a.followUps.Register(r)
			a.slackSends.Register(r)
			a.needsYou.Register(r)
			a.routines.Register(r)
			a.folders.Register(r)
			a.push.Register(r)
			a.webhook.Register(r)
			a.attention.Register(r)
			a.imports.Register(r)
			a.sessionImport.Register(r)
			a.sessionMoves.Register(r)
			a.fs.Register(r)
			a.shellTerms.Register(r)
			a.repoSetup.Register(r)
			a.connectors.Register(r)
			a.conversations.Register(r)
			a.settings.Register(r)
			a.received.Register(r)
			a.dev.Register(r)
			a.browser.Register(r)
			a.devices.Register(r)
			a.deviceTests.Register(r)
			a.storage.Register(r)
			a.panes.Register(r)
			a.cloudSuggest.Register(r)
			a.system.Register(r)
			a.identity.Register(r)
			a.endpoints.Register(r)
			a.hostUpdate.Register(r)
			a.telemetryID.Register(r)
			a.systemInstall.Register(r)
			a.computerUse.Register(r)
			a.dictation.Register(r)
			a.agentAuth.Register(r)
			a.agentMCP.Register(r)
			a.codexPlugins.Register(r)
			a.linkPreview.Register(r)
			a.prPreview.Register(r)
			a.sessionSearch.Register(r)
			a.github.Register(r)
			a.access.Register(r)
			// Sibling REST controllers plug in here.
		})
		// Long-lived streams intentionally bypass the REST timeout middleware.
		a.dictation.RegisterStreams(r)
		a.notifications.RegisterStream(r)
		a.codexAccounts.RegisterStreams(r)
		a.sessions.RegisterStreams(r)
		a.events.Register(r)
	})
	root.With(middleware.Timeout(timeout)).Group(a.automations.RegisterHook)
}

// sessionImportRoute covers the scan and the import: both read every chosen history.
func sessionImportRoute(req *http.Request) bool {
	return chi.RouteContext(req.Context()).RoutePattern() == "/api/v1/session-import"
}

// artifactSnapshotWorkRoute is a request that copies or hashes a whole
// artifact snapshot before it answers.
func artifactSnapshotWorkRoute(req *http.Request) bool {
	if req.Method != http.MethodPost {
		return false
	}
	switch chi.RouteContext(req.Context()).RoutePattern() {
	case "/api/v1/sessions/{sessionId}/artifact-snapshots", "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/part-hashes":
		return true
	}
	return false
}

func attachmentUploadRoute(req *http.Request) bool {
	if req.Method != http.MethodPost {
		return false
	}
	route := chi.RouteContext(req.Context()).RoutePattern()
	// This route only accepts attachments, including from older clients.
	if route == "/api/v1/sessions/{sessionId}/attachments" {
		return true
	}
	if req.Header.Get(attachmentUploadHeader) != "1" {
		return false
	}
	switch route {
	case "/api/v1/sessions",
		"/api/v1/cloud-spawns",
		"/api/v1/orchestrators/delegate",
		"/api/v1/sessions/{sessionId}/send",
		"/api/v1/sessions/{sessionId}/conversation/messages",
		"/api/v1/sessions/{sessionId}/provider-switch",
		"/api/v1/sessions/{sessionId}/conversation/fresh-session",
		"/api/v1/sessions/{sessionId}/conversation/steer",
		"/api/v1/sessions/{sessionId}/conversation/steer-or-send",
		"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/queue/edit",
		"/api/v1/reviews/{reviewId}/conversation/messages",
		"/api/v1/prs/{id}/comments":
		return true
	default:
		return false
	}
}

// notFoundJSON returns the locked envelope for unmatched routes. Chi's default
// 404 is a text/plain body; the API surface must answer JSON so consumers can
// parse it uniformly.
func notFoundJSON(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "ROUTE_NOT_FOUND",
		r.Method+" "+r.URL.Path+" has no handler", nil)
}

// methodNotAllowedJSON returns the locked envelope when a method probes a
// known path without a matching verb (e.g. PUT /projects/{id} after we drop
// the legacy PUT alias).
func methodNotAllowedJSON(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "METHOD_NOT_ALLOWED",
		r.Method+" not allowed on "+r.URL.Path, nil)
}

// memoryPressure is the memory service's cheap pressure read when it offers
// one; nil leaves the route at 501.
func memoryPressure(svc controllers.SessionMemoryService) controllers.MemoryPressureReader {
	if p, ok := svc.(controllers.MemoryPressureReader); ok {
		return p
	}
	return nil
}

// newAgentAccountsController moves sessions through the session service when
// it can, so a move maps errors like every other session command.
func newAgentAccountsController(deps APIDeps) *controllers.AgentAccountsController {
	c := &controllers.AgentAccountsController{Svc: deps.AgentAccounts}
	if mover, ok := deps.Sessions.(controllers.AgentAccountSessionMover); ok {
		c.Sessions = mover
	}
	if next, ok := deps.Conversations.(controllers.AgentAccountNextSetter); ok {
		c.Next = next
	}
	return c
}

// agentBrowserURL is the host's agent browser, or nil when it has none.
// config.Load already accepted only a loopback http URL.
func agentBrowserURL(raw string) *url.URL {
	u, err := url.Parse(raw)
	if raw == "" || err != nil {
		return nil
	}
	return u
}

// userMessageRecorder reuses the session service, which owns session telemetry,
// to report human chat sends. Nil when the service cannot record.
func orchestratorModeMarker(sessions any) controllers.OrchestratorModeMarker {
	marker, _ := sessions.(controllers.OrchestratorModeMarker)
	return marker
}

func userMessageRecorder(sessions any) controllers.UserMessageRecorder {
	recorder, _ := sessions.(controllers.UserMessageRecorder)
	return recorder
}

func transferRoute(req *http.Request) bool {
	switch chi.RouteContext(req.Context()).RoutePattern() {
	case "/api/v1/sessions/{sessionId}/transfer/prepare",
		"/api/v1/sessions/{sessionId}/transfer/{transferId}/archive",
		"/api/v1/sessions/transfer/{transferId}/archive",
		"/api/v1/sessions/{sessionId}/transfer/commit":
		return true
	}
	return false
}

// codexPluginRoute reports the Codex plugin and marketplace routes, which run
// Codex's app-server inside the request.
func codexPluginRoute(req *http.Request) bool {
	pattern := chi.RouteContext(req.Context()).RoutePattern()
	return strings.HasPrefix(pattern, "/api/v1/agents/codex/plugins") ||
		strings.HasPrefix(pattern, "/api/v1/agents/codex/marketplaces")
}

// deviceCommandBudget covers the device provider's own limits: two minutes for
// an install, a launch or a button press through the agent driver, and up to
// three for a shutdown through the hub, after the lease's driver release.
const deviceCommandBudget = 4 * time.Minute

// deviceCommandRoute reports the device routes that run a provider command
// inside the request.
func deviceCommandRoute(req *http.Request) bool {
	switch chi.RouteContext(req.Context()).RoutePattern() {
	case "/api/v1/sessions/{sessionId}/device/install",
		"/api/v1/sessions/{sessionId}/device/launch",
		"/api/v1/sessions/{sessionId}/device/close",
		"/api/v1/sessions/{sessionId}/device/button":
		return true
	}
	return false
}

// accessDeviceRevoked reports whether a request's paired-device credential has
// been revoked since it was accepted, or nil without a device registry. Unpairing
// keeps the device's open connections (one carries the unpair response), and a
// relayed connection is not closed by the LAN listener, so a long-lived stream
// asks this before it reads a transcript.
func accessDeviceRevoked(devices *mobilebridge.AccessDevices) func(requestscope.Credential) bool {
	if devices == nil {
		return nil
	}
	return func(credential requestscope.Credential) bool {
		return credential.Kind == requestscope.CredentialDevice && !devices.Has(credential.DeviceID)
	}
}

// accessDeviceName looks a paired device's name up by ID, or nil without a
// device registry.
func accessDeviceName(devices *mobilebridge.AccessDevices) func(id string) (string, bool) {
	if devices == nil {
		return nil
	}
	return func(id string) (string, bool) {
		for _, device := range devices.List() {
			if device.ID == id {
				return device.Name, true
			}
		}
		return "", false
	}
}

// artifactSnapshots keeps the snapshots of artifacts a phone publishes under
// the data dir; none without one.
func artifactSnapshots(dataDir string) *artifactsnapshot.Store {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	return artifactsnapshot.New(filepath.Join(dataDir, "artifact-snapshots"))
}

func sessionOwners(sessions controllers.SessionService) controllers.SessionOwners {
	owners, _ := sessions.(controllers.SessionOwners)
	return owners
}

func routinePauser(projects any) controllers.RoutinePauser {
	if p, ok := projects.(controllers.RoutinePauser); ok {
		return p
	}
	return nil
}

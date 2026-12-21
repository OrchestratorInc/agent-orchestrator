// Package computeruse is AO's integration with Cua Driver, the computer-use
// driver behind the agents' computer-use tools. It reports whether the driver is
// installed and ready, starts its background service, and runs driver tools
// on an agent's behalf.
//
// The one rule this package exists to enforce: images never come back inline.
// Cua Driver's CLI prints screenshots as base64, which is megabytes of text an
// agent would read into its context. Every call here asks the driver to write
// screenshots to files, decodes any image it still returns inline, and hands
// back file paths under AO's data directory instead.
package computeruse

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// DaemonState is whether Cua Driver's background service answers.
type DaemonState string

// The DaemonState values.
const (
	DaemonRunning DaemonState = "running"
	DaemonStopped DaemonState = "stopped"
	DaemonUnknown DaemonState = "unknown"
)

// PermissionState is one macOS privacy permission as CuaDriver.app holds it.
type PermissionState string

// The PermissionState values.
const (
	PermissionGranted PermissionState = "granted"
	PermissionMissing PermissionState = "missing"
	PermissionUnknown PermissionState = "unknown"
)

// Permissions are the macOS privacy grants Cua Driver needs. They belong to
// CuaDriver.app, not AO, and can only be read while its service runs.
type Permissions struct {
	Accessibility   PermissionState `json:"accessibility" enum:"granted,missing,unknown" description:"Accessibility, needed to read and operate app controls."`
	ScreenRecording PermissionState `json:"screenRecording" enum:"granted,missing,unknown" description:"Screen Recording, needed for screenshots."`
	Granting        bool            `json:"granting" description:"A permission request is waiting on the user in System Settings."`
	GrantError      string          `json:"grantError,omitempty" description:"Why the last permission request failed."`
}

// Status is everything the settings page shows about Cua Driver.
type Status struct {
	Platform        string       `json:"platform" description:"Operating system the daemon runs on: darwin, linux, or windows."`
	Installed       bool         `json:"installed"`
	BinaryPath      string       `json:"binaryPath,omitempty" description:"The cua-driver executable AO runs."`
	Version         string       `json:"version,omitempty"`
	LatestVersion   string       `json:"latestVersion,omitempty" description:"Newest release on the driver's update channel, when it could be checked."`
	UpdateAvailable bool         `json:"updateAvailable"`
	ReleaseNotesURL string       `json:"releaseNotesUrl,omitempty"`
	Daemon          DaemonState  `json:"daemon" enum:"running,stopped,unknown" description:"Whether Cua Driver's background service answers."`
	Permissions     *Permissions `json:"permissions,omitempty" description:"macOS only."`
	ImageDirectory  string       `json:"imageDirectory" description:"Where screenshots from computer-use calls are saved."`
	RunsOn          string       `json:"runsOn,omitempty" description:"The other computer this computer's computer-use steps run on, when one serves it."`
}

// CallRequest runs one driver tool.
type CallRequest struct {
	Tool string `json:"tool" description:"Driver tool name, e.g. list_windows or get_window_state."`
	// Arguments is the tool's JSON object input; empty means {}.
	Arguments map[string]any `json:"arguments,omitempty" description:"Tool arguments as a JSON object."`
	// SessionID groups saved screenshots by AO session and names the driver
	// session the call runs in; empty uses a shared folder and session.
	SessionID string `json:"sessionId,omitempty" description:"AO session the call is made for. Screenshots are saved under it, and calls for the same AO session share one Cua Driver session unless arguments.session names another."`
	// Target is where the calling session was told computer use runs.
	Target string `json:"target,omitempty" description:"Where the calling session was told computer use runs: \"local\" or the remote host ID it runs on. When it no longer matches, the call is refused. Empty skips the check."`
}

// LocalTarget is CallRequest.Target for computer use on this computer.
const LocalTarget = "local"

// Image is a screenshot a call saved to disk.
type Image struct {
	Path     string `json:"path"`
	MimeType string `json:"mimeType"`
}

// CallResult is a tool's output with every image replaced by a file path.
type CallResult struct {
	Tool   string  `json:"tool"`
	Result any     `json:"result" description:"The tool's JSON output. Inline images are replaced by *_file_path fields. After an action, observation holds AO's read of the window: the tree diff and a screenshot file."`
	Images []Image `json:"images" description:"Screenshots this call saved. Open them with an image viewer."`
	// Notice tells the agent the user moved its computer use to another
	// computer than its instructions name.
	Notice string `json:"notice,omitempty" description:"Set when the user moved this session's computer use to another computer than the one it started with: which computer the call ran on."`
}

const (
	probeTimeout  = 10 * time.Second
	callTimeout   = 45 * time.Second
	doctorTimeout = 30 * time.Second
	// batchTimeout is the driver's 60 s limit for a whole run_steps batch,
	// plus time for its step report and closing window read.
	batchTimeout = 75 * time.Second
	// grantTimeout bounds a permission request left waiting on the user.
	grantTimeout = 10 * time.Minute
	// daemonStartWait is how long Start waits for the service to answer.
	daemonStartWait = 8 * time.Second
	probeCacheTTL   = 5 * time.Minute
)

var (
	toolNamePattern   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	unknownSessionArg = regexp.MustCompile(`\bunknown argument session\b`)
	// endedSession is the driver's refusal, on stderr, of a call that names a
	// session that ended: "session has ended; tool call 'click' was rejected.
	// Call start_session with session 'ao-x' to start it again, ...".
	endedSession     = regexp.MustCompile(`^session has ended; tool call '[a-z0-9_]+' was rejected\b`)
	terminalEscape   = regexp.MustCompile(`\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	errNotInstalled  = apierr.Conflict("COMPUTER_USE_NOT_INSTALLED", "Cua Driver is not installed. Install it in Settings > Computer use agents.", nil)
	errDaemonStopped = apierr.Conflict("COMPUTER_USE_DAEMON_STOPPED", "Cua Driver's background service is not running and could not be started. Start it from Settings > Computer use agents.", nil)
)

// errDisabled refuses calls while "Let agents use this computer" is off. A
// chat session started while it was on keeps its tools listed, so turning it
// off also cuts off sessions already running.
var errDisabled = apierr.Forbidden("COMPUTER_USE_DISABLED", "Computer use is turned off. Ask the user to turn on \"Let agents use this computer\" in Settings > Computer use agents.")

// toolNotOffered refuses a driver tool outside the ones AO offers agents. The
// route is loopback-only but open to any local process, such as a terminal
// agent with curl, so it runs no more than chat agents get: no browser tools,
// scripts, whole-screen capture, or driver configuration.
func toolNotOffered(tool string) error {
	return apierr.Forbidden("COMPUTER_USE_TOOL_NOT_OFFERED", fmt.Sprintf("%q is not one of the computer-use tools Orchestrator offers: %s.", tool, strings.Join(agentToolNames, ", ")))
}

// Driver locates and runs the locally installed Cua Driver CLI. Callers build
// every argument themselves; the adapter only finds the binary and executes
// it.
type Driver interface {
	// Locate returns the cua-driver executable, or
	// ports.ErrComputerUseDriverNotFound.
	Locate(ctx context.Context) (string, error)
	// Run executes binary with args and returns its captured output. A non-zero
	// exit is returned as err alongside whatever the command printed.
	Run(ctx context.Context, binary string, args ...string) (stdout, stderr []byte, err error)
	// StartDaemon starts Cua Driver's background service the way its own docs
	// prescribe for this platform and returns without waiting for it to exit.
	StartDaemon(ctx context.Context, binary string) error
}

type statusProbe struct {
	done   chan struct{}
	gen    uint64
	status Status
	err    error
	joined int
}

type binaryStamp struct {
	path    string
	modTime time.Time
	size    int64
}

type cachedVersion struct {
	stamp     binaryStamp
	version   string
	checkedAt time.Time
}

type cachedUpdate struct {
	stamp     binaryStamp
	check     updateCheck
	checkedAt time.Time
}

// Service runs Cua Driver for the settings page and the computer-use tools.
type Service struct {
	driver   Driver
	images   imageStore
	timeline timelineLog
	goos     string
	now      func() time.Time

	background context.Context
	stop       context.CancelFunc
	workers    sync.WaitGroup

	mu sync.Mutex
	// daemonStart is the start of the background service in progress, if any.
	daemonStart    *daemonStart
	statusInFlight *statusProbe
	probeCacheGen  uint64
	versionCache   *cachedVersion
	updateCache    *cachedUpdate
	granting       bool
	grantError     string
	// sessionless are tools the driver refused a `session` argument for.
	sessionless map[string]bool
	snapshots   snapshotWindows
	agentTools  agentToolCache
	// agentToolScans are the tool reads running now, by driver key.
	agentToolScans map[string]*agentToolScan
	// enabled reports "Let agents use this computer"; nil is off.
	enabled func(context.Context) bool
	// remote holds the remote computer-use settings (remote.go), guarded by mu.
	remote remoteStore
	// remoteClients holds the client for the current target (remote.go),
	// guarded by mu; remoteTLS overrides its TLS settings in tests.
	remoteClients map[string]*http.Client
	lender        Lender
	hostID        string
	remoteTLS     *tls.Config
	// activity is which other computers' agents used this one recently, by
	// caller ID; guarded by mu.
	activity map[string]RemoteActivity
	// remoteCalls cancels the calls from other computers running now, by a
	// sequence number; guarded by mu, as is remoteSweptAt, when other
	// computers' screenshot folders were last swept.
	remoteCalls   map[uint64]trackedCall
	remoteCallSeq uint64
	remoteSweptAt time.Time
	// remoteRunning counts the calls from other computers running now, which
	// maxRemoteCalls bounds; guarded by mu.
	remoteRunning int

	dataDir                string
	engineStore            engineConfigStore
	engineCfg              EngineConfig
	gateway                *Gateway
	metrics                *metricsStore
	executorOverride       DeviceExecutor
	visionProviderOverride VisionProvider
	visionHTTPClient       *http.Client
}

// SetEnabled supplies the "Let agents use this computer" setting, which Call
// checks on every call.
func (s *Service) SetEnabled(enabled func(context.Context) bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.enabled = enabled
}

func (s *Service) computerUseEnabled(ctx context.Context) bool {
	s.mu.Lock()
	enabled := s.enabled
	s.mu.Unlock()
	return enabled != nil && enabled(ctx)
}

// New returns a Service that saves screenshots under dataDir/computer-use.
func New(driver Driver, dataDir string) *Service {
	background, stop := context.WithCancel(context.Background())
	engineStore := newEngineConfigStore(dataDir)
	return &Service{
		driver:      driver,
		images:      newImageStore(dataDir),
		goos:        runtime.GOOS,
		now:         time.Now,
		background:  background,
		stop:        stop,
		sessionless: map[string]bool{},
		snapshots:   snapshotWindows{windows: map[string]window{}},
		remote:      newRemoteStore(dataDir),
		dataDir:     dataDir,
		engineStore: engineStore,
		engineCfg:   engineStore.load(),
		gateway:     newGateway(),
		metrics:     &metricsStore{},
	}
}

// Installed reports whether Cua Driver is installed, without probing it.
func (s *Service) Installed(ctx context.Context) (bool, error) {
	_, err := s.driver.Locate(ctx)
	if errors.Is(err, ports.ErrComputerUseDriverNotFound) {
		return false, nil
	}
	return err == nil, err
}

// Close cancels a pending permission request or daemon start and waits for it
// to stop. Cancelling under s.mu orders it against ensureDaemon, which checks
// the background context and adds its worker under the same lock, so no worker
// is added once Wait may have begun.
func (s *Service) Close(ctx context.Context) error {
	if s.gateway != nil {
		s.gateway.StopAll("daemon_shutdown")
	}
	s.mu.Lock()
	s.stop()
	s.mu.Unlock()
	done := make(chan struct{})
	go func() {
		s.workers.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return errors.Errorf("computeruse: drain workers: %w", ctx.Err())
	}
}

// SummaryStatus reports platform and remote routing state from memory without
// invoking cua-driver subprocesses.
func (s *Service) SummaryStatus(_ context.Context) Status {
	return Status{
		Platform:       s.goos,
		Daemon:         DaemonUnknown,
		ImageDirectory: s.images.root,
		RunsOn:         s.runsOn(),
	}
}

// InvalidateProbeCache drops cached driver probes and detaches any in-flight
// status probe so subsequent reads run fresh.
func (s *Service) InvalidateProbeCache() {
	s.mu.Lock()
	s.probeCacheGen++
	s.versionCache = nil
	s.updateCache = nil
	s.statusInFlight = nil
	s.mu.Unlock()
}

func (s *Service) currentTime() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

func stampBinary(binary string) binaryStamp {
	stamp := binaryStamp{path: binary}
	if info, err := os.Stat(binary); err == nil {
		stamp.modTime = info.ModTime()
		stamp.size = info.Size()
	}
	return stamp
}

// Status reports install, service, update, and permission state. A driver
// that is missing is a normal answer, not an error.
func (s *Service) Status(ctx context.Context) (Status, error) {
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	s.mu.Lock()
	if err := s.background.Err(); err != nil {
		s.mu.Unlock()
		return Status{}, err
	}
	probe := s.statusInFlight
	if probe == nil {
		probe = &statusProbe{done: make(chan struct{}), gen: s.probeCacheGen}
		s.statusInFlight = probe
		s.workers.Add(1)
		go s.runStatusProbe(probe)
	}
	probe.joined++
	s.mu.Unlock()
	select {
	case <-probe.done:
		status := probe.status
		status.RunsOn = s.runsOn()
		return status, probe.err
	case <-ctx.Done():
		return Status{}, ctx.Err()
	}
}

func (s *Service) runStatusProbe(probe *statusProbe) {
	defer s.workers.Done()
	status, err := s.probeStatus(s.background, probe.gen)
	s.mu.Lock()
	if s.statusInFlight == probe {
		s.statusInFlight = nil
	}
	probe.status = status
	probe.err = err
	s.mu.Unlock()
	close(probe.done)
}

func (s *Service) probeStatus(ctx context.Context, gen uint64) (Status, error) {
	status := s.SummaryStatus(ctx)
	binary, err := s.driver.Locate(ctx)
	if errors.Is(err, ports.ErrComputerUseDriverNotFound) {
		s.mu.Lock()
		if s.probeCacheGen == gen {
			s.versionCache = nil
			s.updateCache = nil
		}
		s.mu.Unlock()
		return status, nil
	}
	if err != nil {
		return status, err
	}
	status.Installed = true
	status.BinaryPath = binary
	stamp := stampBinary(binary)

	// The update check may reach GitHub; run it beside the local probes.
	var wg sync.WaitGroup
	var update updateCheck
	wg.Add(1)
	go func() {
		defer wg.Done()
		update = s.checkUpdate(ctx, binary, stamp, gen)
	}()
	status.Version = s.versionWithStamp(ctx, binary, stamp, gen)
	status.Daemon = s.daemonState(ctx, binary)
	if s.goos == "darwin" {
		status.Permissions = s.permissions(ctx, binary, status.Daemon)
	}
	wg.Wait()
	status.LatestVersion = update.LatestVersion
	status.UpdateAvailable = update.UpdateAvailable
	status.ReleaseNotesURL = update.ReleaseNotesURL
	return status, nil
}

// StartDaemon starts Cua Driver's background service and waits briefly for
// it to answer.
func (s *Service) StartDaemon(ctx context.Context) (Status, error) {
	binary, err := s.locate(ctx)
	if err != nil {
		return Status{}, err
	}
	if err := s.ensureDaemon(ctx, binary); err != nil {
		return Status{}, err
	}
	s.mu.Lock()
	s.probeCacheGen++
	s.statusInFlight = nil
	s.mu.Unlock()
	return s.Status(ctx)
}

// GrantPermissions asks macOS for the permissions Cua Driver needs. The
// request waits on the user in System Settings, so it runs in the background
// and Status reports its progress.
func (s *Service) GrantPermissions(ctx context.Context) (Status, error) {
	if s.goos != "darwin" {
		return Status{}, apierr.Invalid("COMPUTER_USE_PERMISSIONS_UNSUPPORTED", "Only macOS asks for computer-use permissions.", nil)
	}
	binary, err := s.locate(ctx)
	if err != nil {
		return Status{}, err
	}
	s.mu.Lock()
	if err := s.background.Err(); err != nil {
		s.mu.Unlock()
		return Status{}, err
	}
	if !s.granting {
		s.granting = true
		s.grantError = ""
		s.workers.Add(1)
		go s.grant(binary)
	}
	s.probeCacheGen++
	s.statusInFlight = nil
	s.mu.Unlock()
	return s.Status(ctx)
}

func (s *Service) grant(binary string) {
	defer s.workers.Done()
	ctx, cancel := context.WithTimeout(s.background, grantTimeout)
	defer cancel()
	// `permissions grant` launches CuaDriver.app through LaunchServices, so
	// macOS attributes the request to the driver rather than to AO.
	stdout, stderr, err := s.driver.Run(ctx, binary, "permissions", "grant")
	s.mu.Lock()
	defer s.mu.Unlock()
	s.granting = false
	if err != nil && s.background.Err() == nil {
		s.grantError = commandFailure(err, stdout, stderr)
	}
	s.probeCacheGen++
	s.statusInFlight = nil
}

// Doctor returns the driver's own environment report.
func (s *Service) Doctor(ctx context.Context) (string, error) {
	binary, err := s.locate(ctx)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, doctorTimeout)
	defer cancel()
	stdout, stderr, err := s.driver.Run(ctx, binary, "doctor")
	report := cleanText(string(stdout) + string(stderr))
	if err != nil && report == "" {
		return "", errors.Errorf("cua-driver doctor: %w", err)
	}
	return report, nil
}

// Call runs one driver tool and returns its output with images saved to
// files. With computer use running on another computer, the call runs
// there instead (remote.go). A stopped service is started once and the call
// retried.
func (s *Service) Call(ctx context.Context, request CallRequest) (CallResult, error) {
	tool := strings.TrimSpace(request.Tool)
	if !toolNamePattern.MatchString(tool) {
		return CallResult{}, invalidTool(tool)
	}
	switch tool {
	case "computer_use_task":
		taskReq := taskRequestFromCall(request)
		res, err := s.RunTask(ctx, taskReq)
		if err != nil {
			return CallResult{Tool: tool, Images: res.Images}, err
		}
		return CallResult{Tool: tool, Result: res, Images: res.Images, Notice: res.Notice}, nil
	case "computer_use_stop":
		id := request.SessionID
		if raw, ok := request.Arguments["sessionId"].(string); ok && strings.TrimSpace(raw) != "" {
			id = strings.TrimSpace(raw)
		}
		res, err := s.StopSession(ctx, id, "agent_stop")
		if err != nil {
			return CallResult{Tool: tool, Images: []Image{}}, err
		}
		return CallResult{Tool: tool, Result: res, Images: []Image{}}, nil
	}
	return s.callDriverTool(ctx, request)
}

func taskRequestFromCall(request CallRequest) TaskRequest {
	req := TaskRequest{
		SessionID: request.SessionID,
		Target:    request.Target,
	}
	if request.Arguments == nil {
		return req
	}
	req.Goal, _ = request.Arguments["goal"].(string)
	req.PID = toInt(request.Arguments["pid"])
	req.WindowID = toInt64(request.Arguments["window_id"])
	if req.WindowID == 0 {
		req.WindowID = toInt64(request.Arguments["windowId"])
	}
	req.App, _ = request.Arguments["app"].(string)
	req.WindowTitle, _ = request.Arguments["window_title"].(string)
	if req.WindowTitle == "" {
		req.WindowTitle, _ = request.Arguments["windowTitle"].(string)
	}
	req.MaxSteps = toInt(request.Arguments["max_steps"])
	if req.MaxSteps == 0 {
		req.MaxSteps = toInt(request.Arguments["maxSteps"])
	}
	if v, ok := request.Arguments["dry_run"].(bool); ok {
		req.DryRun = &v
	} else if v, ok := request.Arguments["dryRun"].(bool); ok {
		req.DryRun = &v
	}
	return req
}

func (s *Service) callDriverTool(ctx context.Context, request CallRequest) (CallResult, error) {
	tool := strings.TrimSpace(request.Tool)
	if !toolNamePattern.MatchString(tool) {
		return CallResult{}, invalidTool(tool)
	}
	if mac, on := s.lentScreen(); on {
		return s.callLent(ctx, mac, request)
	}
	to, err := s.forwarding(request.SessionID)
	if err != nil {
		return CallResult{}, err
	}
	s.BindSession(request.SessionID, request.Target)
	notice, err := checkTarget(request.Target, to.target, to.adopted)
	if err != nil {
		return CallResult{}, err
	}
	var result CallResult
	if to.target != nil {
		result, err = s.callRemote(ctx, *to.target, to.credential, to.caller, to.callerName, request)
	} else {
		result, err = s.callHere(ctx, request)
	}
	if err == nil {
		result.Notice = notice
	}
	return result, err
}

// checkTarget refuses a call from a session that started with computer use on
// another computer than the one chosen now: its instructions name that
// computer, so its actions must not silently land elsewhere. A session the
// user moved to the current computer from its own panel (adopted) runs there,
// and the returned notice tells its agent so. An empty expected target (a
// terminal, curl) is not checked.
func checkTarget(expected string, target *RemoteTarget, adopted string) (string, error) {
	expected = strings.TrimSpace(expected)
	if expected == "" {
		return "", nil
	}
	current, label := LocalTarget, "this computer"
	if target != nil {
		current, label = target.HostID, target.Label
	}
	if expected == current {
		return "", nil
	}
	if adopted == current {
		if target == nil {
			return "The user moved computer use for this chat to the computer you run on. You are operating this computer's screen now, not the one your instructions name.", nil
		}
		return fmt.Sprintf("The user moved computer use for this chat to %s. You are operating %s's screen now, not the computer your instructions name.", label, label), nil
	}
	return "", apierr.Conflict("COMPUTER_USE_TARGET_CHANGED", fmt.Sprintf("Computer use for this chat was set up on another computer; it now runs on %s. Start a new chat to use computer use there, or the user can choose %s in this chat's Computer use panel.", label, label), nil)
}

// callHere runs one driver tool on this computer.
func (s *Service) callHere(ctx context.Context, request CallRequest) (CallResult, error) {
	result, _, err := s.callHereAdmitted(ctx, request, false, nil)
	return result, err
}

// callHereAdmitted is callHere with admitted run once the call has passed
// every check, just before the driver runs it. Its middle result is a
// run_steps step's failure that the returned report already describes. A
// remote call keeps its screenshots apart from this computer's sessions.
func (s *Service) callHereAdmitted(ctx context.Context, request CallRequest, remote bool, admitted func()) (CallResult, error, error) {
	tool := strings.TrimSpace(request.Tool)
	if !toolNamePattern.MatchString(tool) {
		return CallResult{}, nil, invalidTool(tool)
	}
	if !s.computerUseEnabled(ctx) {
		return CallResult{}, nil, errDisabled
	}
	if !OfferedTool(tool) {
		return CallResult{}, nil, toolNotOffered(tool)
	}
	if err := checkActions(tool, request.Arguments); err != nil {
		return CallResult{}, nil, err
	}
	arguments := make(map[string]any, len(request.Arguments)+1)
	for key, value := range request.Arguments {
		arguments[key] = value
	}
	scopeOf := s.images.scope
	if remote {
		scopeOf = s.images.remoteScope
	}
	scope, err := scopeOf(request.SessionID)
	if err != nil {
		return CallResult{}, nil, err
	}
	binary, err := s.locate(ctx)
	if err != nil {
		return CallResult{}, nil, err
	}
	if admitted != nil {
		admitted()
	}
	result, stepErr, err := s.run(ctx, binary, scope, tool, request.SessionID, arguments)
	// A run_steps batch whose step failed still returns its report to the
	// agent; the timeline records it as failed, with the step's reason.
	recorded := err
	if recorded == nil {
		recorded = stepErr
	}
	s.recordCall(scope, tool, request.Arguments, result.Images, recorded)
	return result, stepErr, err
}

// run makes one driver call for Call, which has checked the request. stepErr
// is a run_steps step's failure that the returned report already describes.
func (s *Service) run(ctx context.Context, binary, scope, tool, sessionID string, arguments map[string]any) (CallResult, error, error) {
	var stepErr error
	saved := &savedImages{store: s.images, scope: scope, tool: tool, images: []Image{}}
	screenshot := saved.requestScreenshotFile(tool, arguments)
	dropImageFiles(arguments)
	// Each `cua-driver call` is a new connection, and the driver gives each
	// one a disposable implicit session. A pixel click or zoom needs the
	// screenshot an earlier call took in the same session, so every call for
	// one AO session names the same driver session unless the caller chose one.
	_, named := arguments["session"]
	injected := !named && !s.isSessionless(tool)
	if injected {
		arguments["session"] = driverSession(sessionID)
	}
	if tool == "run_steps" {
		if observed := s.prepareObserve(saved, arguments); observed != "" {
			screenshot = observed
		}
	}

	stdout, stderr, runErr := s.callWithDaemon(ctx, binary, tool, arguments)
	if runErr != nil && injected && rejectsSession(stdout) {
		// A refusal runs nothing, so the call can be sent again without it.
		s.markSessionless(tool)
		delete(arguments, "session")
		stdout, stderr, runErr = s.callWithDaemon(ctx, binary, tool, arguments)
	}
	if runErr != nil {
		stdout, stderr, runErr = s.reviveEndedSession(ctx, binary, tool, arguments, stdout, stderr, runErr)
	}
	if runErr != nil && tool == "run_steps" && batchReport(stdout) {
		// A step failed after the batch ran: its per-step report and
		// observation say which step and what the window shows now.
		stepErr = batchFailure(stdout)
		runErr = nil
	}
	// A failed call keeps a screenshot the driver saved before failing, so its
	// timeline step still shows what the window looked like.
	failed := func(err error) (CallResult, error, error) {
		if screenshot != "" {
			saved.adopt(screenshot)
		}
		return CallResult{Tool: tool, Images: saved.images}, nil, err
	}
	if runErr != nil {
		var apiErr *apierr.Error
		if errors.As(runErr, &apiErr) {
			return failed(runErr)
		}
		if daemonNotRunning(stdout, stderr) {
			return failed(errDaemonStopped)
		}
		if ctx.Err() != nil {
			return failed(ctx.Err())
		}
		message := commandFailure(runErr, stdout, stderr)
		if code, _ := refusalCode(stdout); driverRefusalHints[code] != "" {
			message += "\n" + driverRefusalHints[code]
		} else if strings.Contains(strings.ToLower(message), "foreground") {
			message += "\n" + foregroundAdvice
		}
		if needsWebTextAdvice(tool, stdout, stderr) {
			message += "\n" + webTextAdvice
		}
		return failed(apierr.New(driverFailureKind(stdout, stderr), "COMPUTER_USE_CALL_FAILED", message, map[string]any{"tool": tool}))
	}

	var result any
	if err := json.Unmarshal(stdout, &result); err != nil {
		result = map[string]any{"text": cleanText(string(stdout))}
	}
	result = saved.externalize(result)
	if screenshot != "" {
		saved.adopt(screenshot)
	}
	s.rememberReads(arguments["session"], result)
	flagUnrendered(tool, arguments, result)
	noteForegroundAdvice(result)
	noteWebTextAdvice(tool, result)
	if observedTools[tool] {
		result = s.observeAfter(ctx, binary, saved, arguments, result)
	}
	s.images.prune(scope)
	return CallResult{Tool: tool, Result: result, Images: saved.images}, stepErr, nil
}

// callInSession runs one driver call in its named driver session, reviving
// the session once if it has ended.
func (s *Service) callInSession(ctx context.Context, binary, tool string, arguments map[string]any) ([]byte, []byte, error) {
	stdout, stderr, err := s.callWithDaemon(ctx, binary, tool, arguments)
	if err != nil {
		return s.reviveEndedSession(ctx, binary, tool, arguments, stdout, stderr, err)
	}
	return stdout, stderr, nil
}

// reviveEndedSession retries a failed call once when the driver refused it
// because its named session ended: a driver session ends after a few idle
// minutes, and the driver then refuses every call naming it until
// start_session revives the name. Any other failure is returned as it was.
func (s *Service) reviveEndedSession(ctx context.Context, binary, tool string, arguments map[string]any, stdout, stderr []byte, runErr error) ([]byte, []byte, error) {
	label, named := arguments["session"].(string)
	if !named || !sessionEnded(stderr) {
		return stdout, stderr, runErr
	}
	if _, _, err := s.callWithDaemon(ctx, binary, "start_session", map[string]any{"session": label}); err != nil {
		return stdout, stderr, runErr
	}
	return s.callWithDaemon(ctx, binary, tool, arguments)
}

// callWithDaemon runs one driver call, starting a stopped service once and
// retrying.
func (s *Service) callWithDaemon(ctx context.Context, binary, tool string, arguments map[string]any) ([]byte, []byte, error) {
	encoded, err := json.Marshal(arguments)
	if err != nil {
		return nil, nil, err
	}
	stdout, stderr, runErr := s.runCall(ctx, binary, tool, encoded)
	if runErr != nil && daemonNotRunning(stdout, stderr) {
		if err := s.ensureDaemon(ctx, binary); err != nil {
			return nil, nil, err
		}
		stdout, stderr, runErr = s.runCall(ctx, binary, tool, encoded)
	}
	return stdout, stderr, runErr
}

// batchReport reports whether run_steps output is its per-step report. A
// batch the driver refused before running has none.
func batchReport(stdout []byte) bool {
	var report struct {
		Steps []json.RawMessage `json:"steps"`
	}
	return json.Unmarshal(stdout, &report) == nil && len(report.Steps) > 0
}

// batchFailure names the step that failed in a run_steps report, for the
// timeline. The agent reads the whole report.
func batchFailure(stdout []byte) error {
	var report struct {
		Steps []struct {
			Index   int    `json:"index"`
			Tool    string `json:"tool"`
			OK      *bool  `json:"ok"`
			Message string `json:"message"`
			Error   string `json:"error"`
		} `json:"steps"`
	}
	if json.Unmarshal(stdout, &report) != nil {
		return errors.New("a step in the batch failed")
	}
	for _, step := range report.Steps {
		if step.OK == nil || *step.OK {
			continue
		}
		reason := strings.TrimSpace(step.Message)
		if reason == "" {
			reason = strings.TrimSpace(step.Error)
		}
		if reason == "" {
			reason = "failed"
		}
		return errors.Errorf("step %d (%s): %s", step.Index+1, step.Tool, reason)
	}
	return errors.New("a step in the batch failed")
}

func sessionEnded(stderr []byte) bool {
	return endedSession.MatchString(cleanText(string(stderr)))
}

func (s *Service) isSessionless(tool string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessionless[tool]
}

func (s *Service) markSessionless(tool string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessionless[tool] = true
}

// driverSession is the Cua Driver session label for an AO session. Calls made
// outside any AO session share one label, the way they share one screenshot
// folder.
func driverSession(sessionID string) string {
	name := strings.TrimSpace(sessionID)
	if name == "" {
		name = sharedScope
	}
	return "ao-" + name
}

// rejectsSession reports the driver's refusal of an unexpected `session`
// argument: {"status":"refused","refusal":{"code":"invalid_arguments",
// "message":"<tool>: unknown argument session; ..."}}.
func rejectsSession(stdout []byte) bool {
	code, message := refusalCode(stdout)
	return code == "invalid_arguments" && unknownSessionArg.MatchString(message)
}

func (s *Service) runCall(ctx context.Context, binary, tool string, arguments []byte) ([]byte, []byte, error) {
	timeout := callTimeout
	if tool == "run_steps" {
		timeout = batchTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return s.driver.Run(ctx, binary, "call", tool, string(arguments))
}

func (s *Service) locate(ctx context.Context) (string, error) {
	binary, err := s.driver.Locate(ctx)
	if errors.Is(err, ports.ErrComputerUseDriverNotFound) {
		return "", errNotInstalled
	}
	return binary, err
}

// daemonStart is one attempt to start the background service, shared by every
// caller that asks while it runs.
type daemonStart struct {
	done chan struct{}
	err  error
	// joined counts the callers that have joined this attempt. It is never
	// decremented when a waiter gives up; only tests read it, to know every
	// caller has reached the shared start.
	joined int
}

// ensureDaemon starts the service when it is not answering and waits for it.
// Calls that arrive while a start is in progress wait for that start and get
// its result rather than starting another copy: macOS's `open -n` launches a
// new instance every time. The start runs on the service's own context, so a
// caller that gives up does not cut it short for the others.
func (s *Service) ensureDaemon(ctx context.Context, binary string) error {
	s.mu.Lock()
	if err := s.background.Err(); err != nil {
		s.mu.Unlock()
		return err
	}
	start := s.daemonStart
	if start == nil {
		start = &daemonStart{done: make(chan struct{})}
		s.daemonStart = start
		s.workers.Add(1)
		go s.runDaemonStart(start, binary)
	}
	start.joined++
	s.mu.Unlock()
	select {
	case <-start.done:
		return start.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Service) runDaemonStart(start *daemonStart, binary string) {
	defer s.workers.Done()
	err := s.startDaemon(s.background, binary)
	s.mu.Lock()
	s.daemonStart = nil
	start.err = err
	s.mu.Unlock()
	close(start.done)
}

func (s *Service) startDaemon(ctx context.Context, binary string) error {
	if s.daemonState(ctx, binary) == DaemonRunning {
		return nil
	}
	if err := s.driver.StartDaemon(ctx, binary); err != nil {
		return apierr.Unavailable("COMPUTER_USE_DAEMON_START_FAILED", fmt.Sprintf("Could not start Cua Driver's background service: %v", err))
	}
	deadline := time.NewTimer(daemonStartWait)
	defer deadline.Stop()
	tick := time.NewTicker(400 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return errDaemonStopped
		case <-tick.C:
			if s.daemonState(ctx, binary) == DaemonRunning {
				return nil
			}
		}
	}
}

func (s *Service) version(ctx context.Context, binary string) string {
	s.mu.Lock()
	gen := s.probeCacheGen
	s.mu.Unlock()
	return s.versionWithStamp(ctx, binary, stampBinary(binary), gen)
}

func (s *Service) versionWithStamp(ctx context.Context, binary string, stamp binaryStamp, gen uint64) string {
	now := s.currentTime()
	s.mu.Lock()
	if s.versionCache != nil && s.versionCache.stamp == stamp && now.Sub(s.versionCache.checkedAt) < probeCacheTTL {
		v := s.versionCache.version
		s.mu.Unlock()
		return v
	}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	stdout, _, err := s.driver.Run(ctx, binary, "--version")
	if err != nil {
		return ""
	}
	v := parseVersion(string(stdout))
	if v != "" {
		s.mu.Lock()
		if s.probeCacheGen == gen {
			s.versionCache = &cachedVersion{stamp: stamp, version: v, checkedAt: s.currentTime()}
		}
		s.mu.Unlock()
	}
	return v
}

func (s *Service) daemonState(ctx context.Context, binary string) DaemonState {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	stdout, stderr, _ := s.driver.Run(ctx, binary, "status")
	output := strings.ToLower(string(stdout) + string(stderr))
	switch {
	case strings.Contains(output, "not running"):
		return DaemonStopped
	case strings.Contains(output, "is running"):
		return DaemonRunning
	default:
		return DaemonUnknown
	}
}

func (s *Service) permissions(ctx context.Context, binary string, daemon DaemonState) *Permissions {
	s.mu.Lock()
	permissions := &Permissions{Accessibility: PermissionUnknown, ScreenRecording: PermissionUnknown, Granting: s.granting, GrantError: s.grantError}
	s.mu.Unlock()
	// The answer comes from the running service; without it the driver can
	// only report the caller's grants, which are not the ones that matter.
	if daemon != DaemonRunning {
		return permissions
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	stdout, _, err := s.driver.Run(ctx, binary, "permissions", "status", "--json")
	if err != nil {
		return permissions
	}
	var report struct {
		Accessibility   *bool `json:"accessibility"`
		ScreenRecording *bool `json:"screen_recording"`
	}
	if json.Unmarshal(stdout, &report) != nil {
		return permissions
	}
	permissions.Accessibility = permissionState(report.Accessibility)
	permissions.ScreenRecording = permissionState(report.ScreenRecording)
	return permissions
}

type updateCheck struct {
	LatestVersion   string `json:"latest_version"`
	UpdateAvailable bool   `json:"update_available"`
	ReleaseNotesURL string `json:"release_notes_url"`
}

// checkUpdate asks the driver about its update channel. The driver caches
// the answer, so this is cheap after the first call; any failure just leaves
// the update unknown.
func (s *Service) checkUpdate(ctx context.Context, binary string, stamp binaryStamp, gen uint64) updateCheck {
	now := s.currentTime()
	s.mu.Lock()
	if s.updateCache != nil && s.updateCache.stamp == stamp && now.Sub(s.updateCache.checkedAt) < probeCacheTTL {
		check := s.updateCache.check
		s.mu.Unlock()
		return check
	}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	stdout, _, err := s.driver.Run(ctx, binary, "check-update", "--json")
	var check updateCheck
	if err != nil || json.Unmarshal(stdout, &check) != nil {
		return updateCheck{}
	}
	s.mu.Lock()
	if s.probeCacheGen == gen {
		s.updateCache = &cachedUpdate{stamp: stamp, check: check, checkedAt: s.currentTime()}
	}
	s.mu.Unlock()
	return check
}

func permissionState(granted *bool) PermissionState {
	switch {
	case granted == nil:
		return PermissionUnknown
	case *granted:
		return PermissionGranted
	default:
		return PermissionMissing
	}
}

func invalidTool(tool string) error {
	return apierr.Invalid("COMPUTER_USE_INVALID_TOOL", fmt.Sprintf("%q is not a Cua Driver tool name.", tool), nil)
}

func daemonNotRunning(stdout, stderr []byte) bool {
	return bytes.Contains(bytes.ToLower(append(append([]byte(nil), stdout...), stderr...)), []byte("daemon is not running"))
}

// commandFailure is the driver's own explanation of a failure, falling back
// to the exit error.
func commandFailure(err error, stdout, stderr []byte) string {
	message := cleanText(string(stderr))
	if message == "" {
		message = cleanText(string(stdout))
	}
	if message == "" {
		return err.Error()
	}
	const limit = 2000
	if len(message) > limit {
		message = "…" + message[len(message)-limit:]
	}
	return message
}

func cleanText(text string) string {
	return strings.TrimSpace(terminalEscape.ReplaceAllString(strings.ReplaceAll(text, "\r\n", "\n"), ""))
}

// parseVersion reads "cua-driver 0.28.2" (or a bare version).
func parseVersion(output string) string {
	fields := strings.Fields(strings.TrimSpace(output))
	if len(fields) == 0 {
		return ""
	}
	return strings.TrimPrefix(fields[len(fields)-1], "v")
}

package devicetest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type Platform interface {
	Available(ctx context.Context) error
	VerifyBuild(ctx context.Context, localName string) (artifactPath string, err error)
	Install(ctx context.Context, deviceID, artifactPath string) error
	RunTest(ctx context.Context, deviceID, testPlan string) (Result, error)
}

type Result struct {
	Passed    bool              `json:"passed"`
	Summary   string            `json:"summary"`
	Logs      string            `json:"logs,omitempty"`
	Artifacts []string          `json:"artifacts,omitempty"`
	Metrics   map[string]string `json:"metrics,omitempty"`
}

var allowedCaptures = map[string]bool{
	"summary": true, "logs": true, "screenshots": true, "metrics": true,
}

const maxLogsBytes = 256 * 1024

func parseCapture(raw string) map[string]bool {
	m := map[string]bool{"summary": true}
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if allowedCaptures[part] {
			m[part] = true
		}
	}
	return m
}

func filterResult(r *Result, capture map[string]bool) *Result {
	if r == nil {
		return nil
	}
	out := &Result{Passed: r.Passed, Summary: r.Summary}
	if capture["logs"] {
		out.Logs = r.Logs
		if len(out.Logs) > maxLogsBytes {
			out.Logs = out.Logs[:maxLogsBytes] + "\n... truncated at 256 KiB"
		}
	}
	if capture["screenshots"] {
		out.Artifacts = r.Artifacts
	}
	if capture["metrics"] {
		out.Metrics = r.Metrics
	}
	return out
}

type Status struct {
	Running   bool    `json:"running"`
	Cancelled bool    `json:"cancelled,omitempty"`
	Result    *Result `json:"result,omitempty"`
}

type StartRequest struct {
	RequestID   string    `json:"requestId"`
	Platform    string    `json:"platform"`
	BuildRef    string    `json:"buildRef"`
	BuildDigest string    `json:"buildDigest,omitempty"`
	BuildURL    string    `json:"buildURL,omitempty"`
	TestPlan    string    `json:"testPlan"`
	DataCapture string    `json:"dataCapture"`
	DeviceID    string    `json:"deviceId"`
	ExpiresAt   time.Time `json:"expiresAt,omitempty"`
}

type Runner struct {
	Android             Platform
	IOS                 Platform
	TrustedArtifactHost string
	HTTPClient          *http.Client

	mu           sync.Mutex
	runs         map[string]*run
	precancelled map[string]time.Time // requestID → expiry (kept until expiry so duplicate STARTs stay rejected)
}

type run struct {
	req       StartRequest
	cancel    context.CancelFunc
	cancelled atomic.Bool
	done      chan struct{}

	mu     sync.Mutex
	result *Result
	err    error
}

func NewRunner(android, ios Platform) *Runner {
	return &Runner{
		Android:      android,
		IOS:          ios,
		runs:         make(map[string]*run),
		precancelled: make(map[string]time.Time),
	}
}

func (r *Runner) StartTest(ctx context.Context, req StartRequest) (Status, error) {
	if req.BuildRef == "" {
		return Status{}, errors.New("build reference is required")
	}
	if !validRequestID.MatchString(req.RequestID) {
		return Status{}, fmt.Errorf("invalid request ID format: %q", req.RequestID)
	}

	r.mu.Lock()
	if existing, ok := r.runs[req.RequestID]; ok {
		r.mu.Unlock()
		select {
		case <-existing.done:
			existing.mu.Lock()
			result, err := existing.result, existing.err
			existing.mu.Unlock()
			if err != nil {
				return Status{}, err
			}
			return Status{Result: result}, nil
		default:
			return Status{Running: true}, nil
		}
	}

	if exp, ok := r.precancelled[req.RequestID]; ok && (exp.IsZero() || time.Now().Before(exp)) {
		r.mu.Unlock()
		return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "request revoked before start"}}, nil
	}

	if !req.ExpiresAt.IsZero() && time.Now().After(req.ExpiresAt) {
		r.mu.Unlock()
		return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "request expired before start"}}, nil
	}

	var runCtx context.Context
	var runCancel context.CancelFunc
	if !req.ExpiresAt.IsZero() {
		runCtx, runCancel = context.WithDeadline(context.Background(), req.ExpiresAt)
	} else {
		runCtx, runCancel = context.WithCancel(context.Background())
	}
	rn := &run{req: req, cancel: runCancel, done: make(chan struct{})}
	r.runs[req.RequestID] = rn
	r.mu.Unlock()

	if err := validateTestPlan(req.Platform, req.TestPlan); err != nil {
		runCancel()
		r.removeRun(req.RequestID)
		return Status{}, err
	}

	p, err := r.platformFor(ctx, req.Platform)
	if err != nil {
		runCancel()
		r.removeRun(req.RequestID)
		return Status{}, err
	}

	localName := localBuildName(req.RequestID)
	if req.BuildURL != "" {
		if err := r.fetchBuildIfMissing(runCtx, p, req, localName); err != nil {
			ctxErr := runCtx.Err()
			runCancel()
			r.removeRun(req.RequestID)
			if ctxErr != nil {
				return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during build download"}}, nil
			}
			return Status{}, fmt.Errorf("build provisioning failed: %w", err)
		}
	}

	artifactPath, err := p.VerifyBuild(ctx, localName)
	if err != nil {
		runCancel()
		r.removeRun(req.RequestID)
		return Status{}, fmt.Errorf("build verification failed: %w", err)
	}

	if req.BuildDigest != "" {
		if err := verifyDigest(artifactPath, req.BuildDigest); err != nil {
			runCancel()
			r.removeRun(req.RequestID)
			return Status{}, fmt.Errorf("build digest mismatch: %w", err)
		}
	}

	capture := parseCapture(req.DataCapture)

	go func() {
		defer close(rn.done)
		defer runCancel()
		if err := p.Install(runCtx, req.DeviceID, artifactPath); err != nil {
			rn.mu.Lock()
			if runCtx.Err() != nil {
				rn.cancelled.Store(true)
				rn.result = &Result{Passed: false, Summary: "cancelled: approval expired or revoked"}
			} else {
				rn.result = filterResult(&Result{Passed: false, Summary: "install failed", Logs: err.Error()}, capture)
			}
			rn.mu.Unlock()
			return
		}
		result, err := p.RunTest(runCtx, req.DeviceID, req.TestPlan)
		rn.mu.Lock()
		if err != nil {
			if runCtx.Err() != nil {
				rn.cancelled.Store(true)
				rn.result = &Result{Passed: false, Summary: "cancelled: approval expired or revoked"}
			} else {
				rn.result = filterResult(&Result{Passed: false, Summary: "test execution failed", Logs: err.Error()}, capture)
			}
		} else {
			rn.result = filterResult(&result, capture)
		}
		rn.mu.Unlock()
	}()

	return Status{Running: true}, nil
}

func (r *Runner) removeRun(requestID string) {
	r.mu.Lock()
	delete(r.runs, requestID)
	r.mu.Unlock()
}

func (r *Runner) CancelTest(requestID string) {
	r.CancelTestWithExpiry(requestID, time.Time{})
}

func (r *Runner) CancelTestWithExpiry(requestID string, expiresAt time.Time) {
	r.mu.Lock()
	rn, ok := r.runs[requestID]
	r.sweepExpiredPrecancelled()
	if expiresAt.IsZero() {
		expiresAt = time.Now().Add(24 * time.Hour)
	}
	r.precancelled[requestID] = expiresAt
	r.mu.Unlock()
	if ok {
		rn.cancelled.Store(true)
		if rn.cancel != nil {
			rn.cancel()
		}
	}
}

// sweepExpiredPrecancelled removes expired entries. Caller must hold r.mu.
// Active (unexpired) revocations are never evicted — the capacity bound is
// soft so that fail-closed semantics are preserved at saturation.
func (r *Runner) sweepExpiredPrecancelled() {
	now := time.Now()
	for id, exp := range r.precancelled {
		if !exp.IsZero() && now.After(exp) {
			delete(r.precancelled, id)
		}
	}
}

func (r *Runner) PollTest(_ context.Context, requestID string) (Status, error) {
	r.mu.Lock()
	rn, ok := r.runs[requestID]
	r.mu.Unlock()
	if !ok {
		return Status{}, errors.New("unknown test request")
	}

	select {
	case <-rn.done:
		rn.mu.Lock()
		result, err := rn.result, rn.err
		rn.mu.Unlock()
		if err != nil {
			return Status{Result: &Result{Passed: false, Summary: "test execution failed"}}, nil
		}
		return Status{Cancelled: rn.cancelled.Load(), Result: result}, nil
	default:
		if rn.cancelled.Load() {
			return Status{Running: true, Cancelled: true}, nil
		}
		return Status{Running: true}, nil
	}
}

func (r *Runner) platformFor(ctx context.Context, platform string) (Platform, error) {
	switch platform {
	case "android":
		if r.Android == nil {
			return nil, errors.New("android device testing is not available on this host")
		}
		if err := r.Android.Available(ctx); err != nil {
			return nil, fmt.Errorf("android unavailable: %w", err)
		}
		return r.Android, nil
	case "ios":
		if r.IOS == nil {
			return nil, errors.New("ios device testing is not available on this host")
		}
		if err := r.IOS.Available(ctx); err != nil {
			return nil, fmt.Errorf("ios unavailable: %w", err)
		}
		return r.IOS, nil
	}
	return nil, fmt.Errorf("unsupported platform %q", platform)
}

var validRequestID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func validateTestPlan(platform, testPlan string) error {
	if testPlan == "" {
		return errors.New("test plan is required")
	}
	switch platform {
	case "android":
		if !validAndroidComponent.MatchString(testPlan) {
			return fmt.Errorf("invalid Android test component %q: expected package/runner format", testPlan)
		}
	case "ios":
		if !validIOSBundleID.MatchString(testPlan) {
			return fmt.Errorf("invalid iOS test bundle identifier %q", testPlan)
		}
	}
	return nil
}

func localBuildName(requestID string) string {
	return "build-" + requestID
}

func (r *Runner) fetchBuildIfMissing(ctx context.Context, p Platform, req StartRequest, localName string) error {
	if _, err := p.VerifyBuild(ctx, localName); err == nil {
		return nil
	}

	safeURL, err := validateBuildURL(req.BuildURL, r.TrustedArtifactHost)
	if err != nil {
		return err
	}

	var buildDir string
	switch pp := p.(type) {
	case *AndroidPlatform:
		buildDir = pp.BuildDir
	case *IOSPhysicalPlatform:
		buildDir = pp.BuildDir
	default:
		return errors.New("platform does not support build provisioning")
	}
	if err := os.MkdirAll(buildDir, 0o755); err != nil {
		return fmt.Errorf("creating build directory: %w", err)
	}

	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	trustedHost := r.TrustedArtifactHost
	var transport http.RoundTripper
	if r.HTTPClient != nil {
		transport = r.HTTPClient.Transport
	}
	client := &http.Client{
		Transport: transport,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if len(via) > 2 {
				return errors.New("too many redirects")
			}
			if next.URL.Scheme != "https" {
				return fmt.Errorf("redirect to non-HTTPS scheme %q", next.URL.Scheme)
			}
			if next.URL.Host != trustedHost {
				return fmt.Errorf("redirect to untrusted host %q (trusted: %q)", next.URL.Host, trustedHost)
			}
			return nil
		},
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, safeURL, nil)
	if err != nil {
		return fmt.Errorf("invalid build URL for %s", redactURL(req.BuildURL))
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		var urlErr *url.Error
		if errors.As(err, &urlErr) && strings.Contains(urlErr.Err.Error(), "untrusted host") {
			return fmt.Errorf("redirect to untrusted host from %s", redactURL(req.BuildURL))
		}
		return fmt.Errorf("fetching build artifact from %s failed", redactURL(req.BuildURL))
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("build URL %s returned %d", redactURL(req.BuildURL), resp.StatusCode)
	}

	var ext string
	switch req.Platform {
	case "android":
		ext = ".apk"
	case "ios":
		ext = ".app"
	default:
		ext = ""
	}

	dest := filepath.Join(buildDir, localName+ext)
	tmp := dest + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return fmt.Errorf("creating temp file: %w", err)
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		f.Close()
		os.Remove(tmp)
		return fmt.Errorf("downloading build artifact: %w", err)
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("closing build artifact: %w", err)
	}
	if err := os.Rename(tmp, dest); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("installing build artifact: %w", err)
	}

	if req.BuildDigest != "" {
		if err := verifyDigest(dest, req.BuildDigest); err != nil {
			os.Remove(dest)
			return fmt.Errorf("downloaded artifact: %w", err)
		}
	}

	return nil
}

func verifyDigest(path, expected string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("opening artifact for digest check: %w", err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return fmt.Errorf("reading artifact for digest check: %w", err)
	}
	got := "sha256:" + hex.EncodeToString(h.Sum(nil))
	if got != expected {
		return fmt.Errorf("expected %s, got %s", expected, got)
	}
	return nil
}

func validateBuildURL(rawURL, trustedHost string) (string, error) {
	if trustedHost == "" {
		return "", errors.New("no trusted artifact host configured; cannot download build artifacts")
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", fmt.Errorf("invalid build URL")
	}
	if u.Scheme != "https" {
		return "", fmt.Errorf("build URL scheme must be https, got %q", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("build URL must have a host")
	}
	if u.Host != trustedHost {
		return "", fmt.Errorf("build URL host %q is not the trusted artifact origin %q", u.Host, trustedHost)
	}
	safe := &url.URL{
		Scheme:   "https",
		Host:     trustedHost,
		RawPath:  u.RawPath,
		Path:     u.Path,
		RawQuery: u.RawQuery,
	}
	return safe.String(), nil
}

func redactURL(u string) string {
	if i := strings.Index(u, "?"); i >= 0 {
		return u[:i] + "?<redacted>"
	}
	return u
}


type AndroidPlatform struct {
	ADBPath  string
	BuildDir string
	run      func(ctx context.Context, name string, args ...string) ([]byte, error)
}

func (a *AndroidPlatform) Available(ctx context.Context) error {
	out, err := a.exec(ctx, a.adbPath(), "version")
	if err != nil {
		return fmt.Errorf("adb not available: %w", err)
	}
	if !strings.Contains(string(out), "Android Debug Bridge") {
		return errors.New("unexpected adb version output")
	}
	return nil
}

func (a *AndroidPlatform) VerifyBuild(_ context.Context, localName string) (string, error) {
	path := filepath.Join(a.BuildDir, localName+".apk")
	if a.run != nil {
		return path, nil
	}
	if _, err := os.Stat(path); err != nil {
		return "", fmt.Errorf("build artifact not found at %s: supply a buildURL for first-run provisioning", path)
	}
	return path, nil
}

func (a *AndroidPlatform) Install(ctx context.Context, deviceID, artifactPath string) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	out, err := a.exec(ctx, a.adbPath(), "-s", deviceID, "install", "-r", "-t", artifactPath)
	if err != nil {
		return fmt.Errorf("adb install failed on %s: %s: %w", deviceID, string(out), err)
	}
	return nil
}

var validAndroidComponent = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+(/\.[a-zA-Z][a-zA-Z0-9_]*|/[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*)?$`)

func (a *AndroidPlatform) RunTest(ctx context.Context, deviceID, testPlan string) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	out, err := a.exec(ctx, a.adbPath(), "-s", deviceID, "shell", "am", "instrument", "-w", "-r", testPlan)
	logs := string(out)
	if err != nil {
		return Result{Passed: false, Summary: "test execution failed", Logs: logs + "\n" + err.Error()}, nil
	}
	return ParseAndroidResult(logs), nil
}

var androidOKPattern = regexp.MustCompile(`OK \((\d+) tests?\)`)
var androidRunPattern = regexp.MustCompile(`Tests run:\s*(\d+),\s*Failures:\s*(\d+)`)
var androidSkippedPattern = regexp.MustCompile(`Tests run:\s*(\d+),\s*Failures:\s*0,\s*Errors:\s*0,\s*Skipped:\s*(\d+)`)

const maxReasonableTestCount = 1_000_000

func ParseAndroidResult(logs string) Result {
	if logs == "" {
		return Result{Passed: false, Summary: "empty instrumentation output"}
	}

	hasAbort := strings.Contains(logs, "INSTRUMENTATION_ABORTED")
	hasFailures := strings.Contains(logs, "FAILURES!!!")
	hasOK := androidOKPattern.MatchString(logs)

	if hasAbort {
		return Result{Passed: false, Summary: "instrumentation aborted", Logs: logs}
	}

	if hasFailures {
		if m := androidRunPattern.FindStringSubmatch(logs); m != nil {
			total, _ := strconv.Atoi(m[1])
			failed, _ := strconv.Atoi(m[2])
			if total > maxReasonableTestCount || failed > maxReasonableTestCount {
				return Result{Passed: false, Summary: "unreasonable test count in output", Logs: logs}
			}
			return Result{
				Passed:  false,
				Summary: fmt.Sprintf("%d tests, %d failed", total, failed),
				Logs:    logs,
				Metrics: map[string]string{"tests": strconv.Itoa(total), "failed": strconv.Itoa(failed)},
			}
		}
		return Result{Passed: false, Summary: "tests failed", Logs: logs}
	}

	if hasOK {
		if hasFailures {
			return Result{Passed: false, Summary: "conflicting pass and failure markers in output", Logs: logs}
		}
		m := androidOKPattern.FindStringSubmatch(logs)
		count, _ := strconv.Atoi(m[1])
		if count == 0 {
			return Result{Passed: false, Summary: "no tests executed (OK with zero count)", Logs: logs}
		}
		if count > maxReasonableTestCount {
			return Result{Passed: false, Summary: "unreasonable test count in output", Logs: logs}
		}
		if sm := androidSkippedPattern.FindStringSubmatch(logs); sm != nil {
			skipped, _ := strconv.Atoi(sm[2])
			total, _ := strconv.Atoi(sm[1])
			if skipped > 0 && skipped == total {
				return Result{
					Passed:  false,
					Summary: fmt.Sprintf("all %d tests were skipped", total),
					Logs:    logs,
					Metrics: map[string]string{"tests": strconv.Itoa(total), "skipped": strconv.Itoa(skipped)},
				}
			}
		}
		return Result{
			Passed:  true,
			Summary: fmt.Sprintf("all %d tests passed", count),
			Logs:    logs,
			Metrics: map[string]string{"tests": strconv.Itoa(count), "failed": "0"},
		}
	}

	return Result{Passed: false, Summary: "no passing test evidence in output", Logs: logs}
}

func (a *AndroidPlatform) exec(ctx context.Context, name string, args ...string) ([]byte, error) {
	if a.run != nil {
		return a.run(ctx, name, args...)
	}
	return exec.CommandContext(ctx, name, args...).CombinedOutput()
}

func (a *AndroidPlatform) adbPath() string {
	if a.ADBPath != "" {
		return a.ADBPath
	}
	return "adb"
}

type IOSPhysicalPlatform struct {
	DevicectlPath string
	BuildDir      string
	xctestrunPath string
	run           func(ctx context.Context, name string, args ...string) ([]byte, error)
}

func (i *IOSPhysicalPlatform) Available(ctx context.Context) error {
	out, err := i.exec(ctx, i.devicectlPath(), "list", "devices")
	if err != nil {
		return fmt.Errorf("devicectl not available (Xcode 15+ required): %w", err)
	}
	_ = out
	return nil
}

func (i *IOSPhysicalPlatform) VerifyBuild(_ context.Context, localName string) (string, error) {
	path := filepath.Join(i.BuildDir, localName+".app")
	if i.run != nil {
		i.xctestrunPath = filepath.Join(i.BuildDir, localName+".xctestrun")
		return path, nil
	}
	if _, err := os.Stat(path); err != nil {
		return "", fmt.Errorf("build artifact not found at %s: supply a buildURL for first-run provisioning", path)
	}
	xctestrun := filepath.Join(i.BuildDir, localName+".xctestrun")
	if _, err := os.Stat(xctestrun); err != nil {
		return "", fmt.Errorf("xctestrun not found at %s: build package must include a companion .xctestrun", xctestrun)
	}
	i.xctestrunPath = xctestrun
	return path, nil
}

func (i *IOSPhysicalPlatform) Install(ctx context.Context, deviceID, artifactPath string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	out, err := i.exec(ctx, i.devicectlPath(), "device", "install", "app", "--device", deviceID, artifactPath)
	if err != nil {
		return fmt.Errorf("devicectl install failed on %s: %s: %w", deviceID, string(out), err)
	}
	return nil
}

var validIOSBundleID = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z][a-zA-Z0-9-]*)+$`)

func (i *IOSPhysicalPlatform) RunTest(ctx context.Context, deviceID, testPlan string) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	resultBundle := filepath.Join(os.TempDir(), fmt.Sprintf("devicetest-%s-%d.xcresult", deviceID, time.Now().UnixNano()))

	xctestrunPath := i.xctestrunPath
	if xctestrunPath == "" {
		return Result{Passed: false, Summary: "no xctestrun configuration available"}, fmt.Errorf("xctestrun path not set for this test request")
	}

	out, err := i.exec(ctx, "xcodebuild", "test-without-building",
		"-xctestrun", xctestrunPath,
		"-destination", "platform=iOS,id="+deviceID,
		"-only-testing:"+testPlan,
		"-resultBundlePath", resultBundle,
	)
	launchLogs := string(out)
	launchFailed := err != nil

	resultOut, err2 := i.exec(ctx, "xcresulttool", "get", "--format", "json", "--path", resultBundle)
	if err2 != nil {
		if launchFailed {
			return Result{Passed: false, Summary: "test execution failed and xcresult missing", Logs: launchLogs}, nil
		}
		return Result{Passed: false, Summary: "xcresult bundle missing or unreadable", Logs: launchLogs}, nil
	}

	result, parseErr := ParseXCResult(resultOut, launchLogs)
	if parseErr != nil {
		return result, parseErr
	}
	if launchFailed && result.Passed {
		result.Passed = false
		result.Summary = "xcodebuild exited with error despite passing xcresult"
	}
	return result, nil
}

func (i *IOSPhysicalPlatform) exec(ctx context.Context, name string, args ...string) ([]byte, error) {
	if i.run != nil {
		return i.run(ctx, name, args...)
	}
	return exec.CommandContext(ctx, name, args...).CombinedOutput()
}

func (i *IOSPhysicalPlatform) devicectlPath() string {
	if i.DevicectlPath != "" {
		return i.DevicectlPath
	}
	return "xcrun"
}

type xcResultSummary struct {
	Actions []xcResultAction `json:"actions"`
}

type xcResultAction struct {
	ActionResult xcActionResult `json:"actionResult"`
}

type xcActionResult struct {
	TestsRef *xcResultRef     `json:"testsRef"`
	Status   string           `json:"status"`
	Metrics  *xcResultMetrics `json:"metrics"`
}

type xcResultRef struct {
	ID string `json:"id"`
}

type xcResultMetrics struct {
	TestsCount        int `json:"testsCount"`
	TestsFailedCount  int `json:"testsFailedCount"`
	TestsSkippedCount int `json:"testsSkippedCount"`
}

func ParseXCResult(data []byte, logs string) (Result, error) {
	if len(data) == 0 {
		return Result{Passed: false, Summary: "empty xcresult data"}, nil
	}

	var summary xcResultSummary
	if err := json.Unmarshal(data, &summary); err != nil {
		return Result{Passed: false, Summary: "malformed xcresult", Logs: err.Error()}, nil
	}

	if len(summary.Actions) == 0 {
		return Result{Passed: false, Summary: "xcresult contains no test actions"}, nil
	}

	totalTests := 0
	totalFailed := 0
	totalSkipped := 0
	allSucceeded := true

	for _, action := range summary.Actions {
		if action.ActionResult.Status != "succeeded" {
			allSucceeded = false
		}
		if m := action.ActionResult.Metrics; m != nil {
			totalTests += m.TestsCount
			totalFailed += m.TestsFailedCount
			totalSkipped += m.TestsSkippedCount
		}
	}

	if totalTests == 0 {
		return Result{
			Passed:  false,
			Summary: "no tests executed (zero test count in xcresult)",
			Logs:    logs,
		}, nil
	}

	executed := totalTests - totalSkipped
	if executed == 0 {
		return Result{
			Passed:  false,
			Summary: fmt.Sprintf("all %d tests were skipped", totalTests),
			Logs:    logs,
			Metrics: map[string]string{
				"tests":   fmt.Sprintf("%d", totalTests),
				"failed":  fmt.Sprintf("%d", totalFailed),
				"skipped": fmt.Sprintf("%d", totalSkipped),
			},
		}, nil
	}

	passed := allSucceeded && totalFailed == 0 && totalSkipped == 0
	s := fmt.Sprintf("%d tests, %d failed, %d skipped", totalTests, totalFailed, totalSkipped)
	if passed {
		s = fmt.Sprintf("all %d tests passed", totalTests)
	}

	return Result{
		Passed:  passed,
		Summary: s,
		Logs:    logs,
		Metrics: map[string]string{
			"tests":   fmt.Sprintf("%d", totalTests),
			"failed":  fmt.Sprintf("%d", totalFailed),
			"skipped": fmt.Sprintf("%d", totalSkipped),
		},
	}, nil
}

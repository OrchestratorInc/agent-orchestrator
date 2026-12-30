package devicetest

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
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

type BuildPaths struct {
	ArchivePath  string // the downloaded archive (.zip)
	AppPath      string // main app: .apk (Android) or .app (iOS)
	TestPath     string // instrumentation .apk (Android) or .xctestrun (iOS)
	ExtractedDir string // directory containing extracted files
}

type Platform interface {
	Available(ctx context.Context) error
	VerifyBuild(ctx context.Context, localName string) (BuildPaths, error)
	Install(ctx context.Context, deviceID string, paths BuildPaths) error
	RunTest(ctx context.Context, deviceID, testPlan string, paths BuildPaths) (Result, error)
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
	provisioning map[string]context.CancelFunc // requestID → cancel for in-progress provisioning
	precancelled map[string]time.Time          // requestID → expiry (kept until expiry so duplicate STARTs stay rejected)
}

type run struct {
	req       StartRequest
	cancel    context.CancelFunc
	cancelled atomic.Bool
	done      chan struct{}

	mu        sync.Mutex
	result    *Result
	err       error
	reapAfter time.Time
}

func NewRunner(android, ios Platform) *Runner {
	return &Runner{
		Android:      android,
		IOS:          ios,
		runs:         make(map[string]*run),
		provisioning: make(map[string]context.CancelFunc),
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
	r.sweepExpired()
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
			return Status{Cancelled: existing.cancelled.Load(), Result: result}, nil
		default:
			return Status{Running: true, Cancelled: existing.cancelled.Load()}, nil
		}
	}

	if _, ok := r.provisioning[req.RequestID]; ok {
		r.mu.Unlock()
		return Status{}, fmt.Errorf("build provisioning already in progress for request %s", req.RequestID)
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
	r.provisioning[req.RequestID] = runCancel
	r.mu.Unlock()

	provisionFailed := func(wasCancelled bool) {
		runCancel()
		r.mu.Lock()
		delete(r.provisioning, req.RequestID)
		cancelExp, revoked := r.precancelled[req.RequestID]
		stopped := wasCancelled ||
			(revoked && (cancelExp.IsZero() || time.Now().Before(cancelExp))) ||
			(!req.ExpiresAt.IsZero() && time.Now().After(req.ExpiresAt))
		if stopped {
			r.runs[req.RequestID] = terminalCancelledRun(req.ExpiresAt)
		}
		r.mu.Unlock()
	}

	if err := validateTestPlan(req.Platform, req.TestPlan); err != nil {
		provisionFailed(runCtx.Err() != nil)
		return Status{}, err
	}

	p, err := r.platformFor(runCtx, req.Platform)
	if err != nil {
		cancelled := runCtx.Err() != nil
		provisionFailed(cancelled)
		if cancelled {
			return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during setup"}}, nil
		}
		return Status{}, err
	}

	localName := localBuildName(req.RequestID)
	if err := r.fetchBuildIfMissing(runCtx, p, req, localName); err != nil {
		cancelled := runCtx.Err() != nil
		provisionFailed(cancelled)
		if cancelled {
			return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during build download"}}, nil
		}
		return Status{}, fmt.Errorf("build provisioning failed: %w", err)
	}

	paths, err := p.VerifyBuild(runCtx, localName)
	if err != nil {
		cancelled := runCtx.Err() != nil
		provisionFailed(cancelled)
		if cancelled {
			return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during build verification"}}, nil
		}
		return Status{}, fmt.Errorf("build verification failed: %w", err)
	}

	if ap, ok := p.(*AndroidPlatform); ok {
		if err := ap.verifyAPKMetadata(runCtx, paths, req.TestPlan); err != nil {
			cancelled := runCtx.Err() != nil
			provisionFailed(cancelled)
			if cancelled {
				return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during metadata verification"}}, nil
			}
			return Status{}, fmt.Errorf("APK metadata verification failed: %w", err)
		}
	}
	resolvedTestPlan := req.TestPlan
	var iosInstallApps []string
	if ip, ok := p.(*IOSPhysicalPlatform); ok {
		verified, err := ip.verifyXCTestRunPackage(paths, req.TestPlan)
		if err != nil {
			cancelled := runCtx.Err() != nil
			provisionFailed(cancelled)
			if cancelled {
				return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during setup"}}, nil
			}
			return Status{}, fmt.Errorf("iOS package verification failed: %w", err)
		}
		if len(verified.AppPaths) == 0 {
			provisionFailed(runCtx.Err() != nil)
			return Status{}, fmt.Errorf("iOS package verification produced no install paths for %q", req.TestPlan)
		}
		resolvedTestPlan = verified.Name
		iosInstallApps = verified.AppPaths
	}

	capture := parseCapture(req.DataCapture)

	r.mu.Lock()
	delete(r.provisioning, req.RequestID)
	cancelExp, revoked := r.precancelled[req.RequestID]
	if (revoked && (cancelExp.IsZero() || time.Now().Before(cancelExp))) || (!req.ExpiresAt.IsZero() && time.Now().After(req.ExpiresAt)) {
		r.runs[req.RequestID] = terminalCancelledRun(req.ExpiresAt)
		r.mu.Unlock()
		runCancel()
		return Status{Cancelled: true, Result: &Result{Passed: false, Summary: "cancelled during setup"}}, nil
	}
	rn := &run{req: req, cancel: runCancel, done: make(chan struct{})}
	r.runs[req.RequestID] = rn
	r.mu.Unlock()

	go func() {
		defer func() {
			rn.mu.Lock()
			rn.reapAfter = retentionDeadline(rn.req.ExpiresAt)
			rn.req = StartRequest{}
			rn.cancel = nil
			rn.mu.Unlock()
			close(rn.done)
		}()
		defer runCancel()
		if len(iosInstallApps) > 0 {
			for _, app := range iosInstallApps {
				installPaths := paths
				installPaths.AppPath = app
				if err := p.Install(runCtx, req.DeviceID, installPaths); err != nil {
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
			}
		} else if err := p.Install(runCtx, req.DeviceID, paths); err != nil {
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
		result, err := p.RunTest(runCtx, req.DeviceID, resolvedTestPlan, paths)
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

const terminalRetention = time.Hour

func retentionDeadline(expiresAt time.Time) time.Time {
	reap := time.Now().Add(terminalRetention)
	if !expiresAt.IsZero() && expiresAt.After(reap) {
		reap = expiresAt
	}
	return reap
}

func terminalCancelledRun(expiresAt time.Time) *run {
	rn := &run{done: make(chan struct{}), reapAfter: retentionDeadline(expiresAt)}
	rn.cancelled.Store(true)
	rn.result = &Result{Passed: false, Summary: "cancelled during setup"}
	close(rn.done)
	return rn
}

func (r *Runner) CancelTest(requestID string) {
	r.CancelTestWithExpiry(requestID, time.Time{})
}

func (r *Runner) CancelTestWithExpiry(requestID string, expiresAt time.Time) {
	r.mu.Lock()
	rn, ok := r.runs[requestID]
	provCancel, provisioning := r.provisioning[requestID]
	r.sweepExpired()
	if expiresAt.IsZero() {
		expiresAt = time.Now().Add(24 * time.Hour)
	}
	r.precancelled[requestID] = expiresAt
	r.mu.Unlock()
	if ok {
		rn.cancelled.Store(true)
		rn.mu.Lock()
		cancel := rn.cancel
		rn.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	}
	if provisioning {
		provCancel()
	}
}

// sweepExpired removes expired precancelled entries and completed runs past
// their retention window. Caller must hold r.mu.
func (r *Runner) sweepExpired() {
	now := time.Now()
	for id, exp := range r.precancelled {
		if !exp.IsZero() && now.After(exp) {
			delete(r.precancelled, id)
		}
	}
	for id, rn := range r.runs {
		select {
		case <-rn.done:
			rn.mu.Lock()
			reap := !rn.reapAfter.IsZero() && now.After(rn.reapAfter)
			rn.mu.Unlock()
			if reap {
				delete(r.runs, id)
			}
		default:
		}
	}
}

func (r *Runner) PollTest(_ context.Context, requestID string) (Status, error) {
	r.mu.Lock()
	rn, ok := r.runs[requestID]
	_, provisioning := r.provisioning[requestID]
	r.mu.Unlock()
	if !ok {
		if provisioning {
			return Status{Running: true}, nil
		}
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
		if !validIOSTestPlan.MatchString(testPlan) {
			return fmt.Errorf("invalid iOS test plan identifier %q", testPlan)
		}
	}
	return nil
}

func localBuildName(requestID string) string {
	return "build-" + requestID
}

func (r *Runner) fetchBuildIfMissing(ctx context.Context, p Platform, req StartRequest, localName string) error {
	var buildDir string
	switch pp := p.(type) {
	case *AndroidPlatform:
		buildDir = pp.BuildDir
	case *IOSPhysicalPlatform:
		buildDir = pp.BuildDir
	default:
		return nil
	}

	if err := os.MkdirAll(buildDir, 0o755); err != nil {
		return fmt.Errorf("creating build directory: %w", err)
	}

	archiveDest := filepath.Join(buildDir, localName+".zip")

	if _, err := os.Stat(archiveDest); err != nil {
		if req.BuildURL == "" {
			return fmt.Errorf("no verified archive at %s: supply a buildURL for provisioning", filepath.Base(archiveDest))
		}
		if req.BuildDigest == "" {
			return errors.New("build digest is required")
		}
		safeURL, err := validateBuildURL(req.BuildURL, r.TrustedArtifactHost)
		if err != nil {
			return err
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

		tmp := archiveDest + ".tmp"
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
		if err := os.Rename(tmp, archiveDest); err != nil {
			os.Remove(tmp)
			return fmt.Errorf("installing build artifact: %w", err)
		}
	}

	if req.BuildDigest == "" {
		return errors.New("build digest is required for cached archive")
	}
	if err := verifyDigest(archiveDest, req.BuildDigest); err != nil {
		os.Remove(archiveDest)
		return fmt.Errorf("archive digest mismatch: %w", err)
	}

	extractDir := filepath.Join(buildDir, localName)
	if err := os.RemoveAll(extractDir); err != nil {
		return fmt.Errorf("cleaning extraction directory: %w", err)
	}
	if err := extractZip(archiveDest, extractDir, req.Platform); err != nil {
		os.RemoveAll(extractDir)
		return fmt.Errorf("extracting build archive: %w", err)
	}

	return nil
}

const maxZipEntrySize = 500 * 1024 * 1024
const maxZipEntries = 100

func extractZip(archive, destDir, platform string) error {
	r, err := zip.OpenReader(archive)
	if err != nil {
		return fmt.Errorf("opening zip: %w", err)
	}
	defer r.Close()

	absDestDir, err := filepath.Abs(destDir)
	if err != nil {
		return fmt.Errorf("resolving extraction directory: %w", err)
	}
	if err := os.MkdirAll(absDestDir, 0o755); err != nil {
		return err
	}
	prefix := absDestDir + string(filepath.Separator)
	count := 0
	for _, f := range r.File {
		count++
		if count > maxZipEntries {
			return errors.New("too many entries in archive")
		}

		clean := filepath.FromSlash(filepath.Clean(f.Name))
		if clean == "." || strings.HasPrefix(clean, "..") {
			return fmt.Errorf("unsafe path in archive: %q", f.Name)
		}

		dest := filepath.Join(absDestDir, clean)
		if !strings.HasPrefix(dest, prefix) {
			return fmt.Errorf("path escapes extraction directory: %q", f.Name)
		}
		rel := dest[len(prefix):]

		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlinks not allowed in archive: %q", f.Name)
		}

		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(dest, 0o755); err != nil {
				return fmt.Errorf("creating directory %q: %w", rel, err)
			}
			continue
		}

		if !isAllowedArtifact(rel, platform) {
			continue
		}
		if f.UncompressedSize64 > maxZipEntrySize {
			return fmt.Errorf("entry %q exceeds size limit", rel)
		}

		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return fmt.Errorf("creating parent for %q: %w", rel, err)
		}
		rc, err := f.Open()
		if err != nil {
			return fmt.Errorf("opening entry %q: %w", rel, err)
		}
		perm := f.Mode().Perm()
		if perm&0o111 != 0 {
			perm = 0o755
		} else {
			perm = 0o644
		}
		out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
		if err != nil {
			rc.Close()
			return fmt.Errorf("creating %q: %w", rel, err)
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, int64(maxZipEntrySize)+1))
		rc.Close()
		out.Close()
		if copyErr != nil {
			return fmt.Errorf("extracting %q: %w", rel, copyErr)
		}
	}
	return nil
}

func isAllowedArtifact(cleanPath, platform string) bool {
	parts := strings.Split(cleanPath, string(filepath.Separator))
	switch platform {
	case "android":
		return len(parts) == 1 && strings.HasSuffix(cleanPath, ".apk")
	case "ios":
		if len(parts) == 1 {
			return strings.HasSuffix(cleanPath, ".xctestrun")
		}
		return strings.HasSuffix(parts[0], ".app") || strings.HasSuffix(parts[0], ".xctest")
	}
	return false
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
	ADBPath         string
	ApkAnalyzerPath string
	BuildDir        string
	run             func(ctx context.Context, name string, args ...string) ([]byte, error)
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

func (a *AndroidPlatform) VerifyBuild(_ context.Context, localName string) (BuildPaths, error) {
	extractDir := filepath.Join(a.BuildDir, localName)
	archivePath := filepath.Join(a.BuildDir, localName+".zip")
	entries, err := os.ReadDir(extractDir)
	if err != nil {
		return BuildPaths{}, fmt.Errorf("extracted build not found at %s: supply a buildURL for first-run provisioning", extractDir)
	}
	var appPaths, testPaths []string
	for _, e := range entries {
		name := e.Name()
		if strings.HasSuffix(name, ".apk") {
			if strings.Contains(name, "test") || strings.Contains(name, "androidTest") {
				testPaths = append(testPaths, filepath.Join(extractDir, name))
			} else {
				appPaths = append(appPaths, filepath.Join(extractDir, name))
			}
		}
	}
	if len(appPaths) == 0 {
		return BuildPaths{}, fmt.Errorf("no app APK found in %s", extractDir)
	}
	if len(appPaths) > 1 {
		return BuildPaths{}, fmt.Errorf("ambiguous: %d app APKs found in %s", len(appPaths), extractDir)
	}
	if len(testPaths) == 0 {
		return BuildPaths{}, fmt.Errorf("no instrumentation test APK found in %s", extractDir)
	}
	if len(testPaths) > 1 {
		return BuildPaths{}, fmt.Errorf("ambiguous: %d test APKs found in %s", len(testPaths), extractDir)
	}
	return BuildPaths{
		ArchivePath:  archivePath,
		AppPath:      appPaths[0],
		TestPath:     testPaths[0],
		ExtractedDir: extractDir,
	}, nil
}

func (a *AndroidPlatform) Install(ctx context.Context, deviceID string, paths BuildPaths) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	out, err := a.exec(ctx, a.adbPath(), "-s", deviceID, "install", "-r", "-t", paths.AppPath)
	if err != nil {
		return fmt.Errorf("adb install app failed on %s: %s: %w", deviceID, string(out), err)
	}
	out, err = a.exec(ctx, a.adbPath(), "-s", deviceID, "install", "-r", "-t", paths.TestPath)
	if err != nil {
		return fmt.Errorf("adb install test APK failed on %s: %s: %w", deviceID, string(out), err)
	}
	return nil
}

var validAndroidComponent = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+(/\.[a-zA-Z][a-zA-Z0-9_]*|/[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*)?$`)

func (a *AndroidPlatform) RunTest(ctx context.Context, deviceID, testPlan string, _ BuildPaths) (Result, error) {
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

type apkMetadata struct {
	PackageName string
	// For test APKs: the instrumentation target package and runner class.
	InstrumentationTarget string
	InstrumentationRunner string
}

func parseManifestXML(xmlData string) apkMetadata {
	m := apkMetadata{}
	type manifest struct {
		Package         string `xml:"package,attr"`
		Instrumentation []struct {
			Name          string `xml:"http://schemas.android.com/apk/res/android name,attr"`
			TargetPackage string `xml:"http://schemas.android.com/apk/res/android targetPackage,attr"`
		} `xml:"instrumentation"`
	}
	var doc manifest
	if err := xml.Unmarshal([]byte(xmlData), &doc); err != nil {
		return m
	}
	m.PackageName = doc.Package
	if len(doc.Instrumentation) == 1 {
		inst := doc.Instrumentation[0]
		m.InstrumentationTarget = inst.TargetPackage
		runner := inst.Name
		if strings.HasPrefix(runner, ".") && doc.Package != "" {
			runner = doc.Package + runner
		}
		m.InstrumentationRunner = runner
	}
	return m
}

func (a *AndroidPlatform) readAPKMetadata(ctx context.Context, apkPath string) (apkMetadata, error) {
	out, err := a.exec(ctx, a.apkAnalyzerPath(), "manifest", "print", apkPath)
	if err != nil {
		return apkMetadata{}, fmt.Errorf("apkanalyzer manifest print failed for %s: %w", filepath.Base(apkPath), err)
	}
	m := parseManifestXML(string(out))
	if m.PackageName == "" {
		return apkMetadata{}, fmt.Errorf("no package name in manifest of %s", filepath.Base(apkPath))
	}
	return m, nil
}

func (a *AndroidPlatform) verifyAPKMetadata(ctx context.Context, paths BuildPaths, testPlan string) error {
	appMeta, err := a.readAPKMetadata(ctx, paths.AppPath)
	if err != nil {
		return fmt.Errorf("cannot read app APK metadata: %w", err)
	}

	testMeta, err := a.readAPKMetadata(ctx, paths.TestPath)
	if err != nil {
		return fmt.Errorf("cannot read test APK metadata: %w", err)
	}
	if testMeta.InstrumentationTarget == "" {
		return fmt.Errorf("test APK has no instrumentation target")
	}
	if testMeta.InstrumentationRunner == "" {
		return fmt.Errorf("test APK has no instrumentation runner")
	}

	if testMeta.InstrumentationTarget != appMeta.PackageName {
		return fmt.Errorf("test APK targets %q but app APK is %q", testMeta.InstrumentationTarget, appMeta.PackageName)
	}

	parts := strings.SplitN(testPlan, "/", 2)
	if len(parts) != 2 {
		return fmt.Errorf("testPlan %q is not in package/runner format", testPlan)
	}
	planPkg, planRunner := parts[0], parts[1]

	if planPkg != testMeta.PackageName {
		return fmt.Errorf("testPlan package %q does not match test APK package %q", planPkg, testMeta.PackageName)
	}

	normalizedPlanRunner := expandRelativeClass(planPkg, planRunner)
	normalizedMetaRunner := expandRelativeClass(testMeta.PackageName, testMeta.InstrumentationRunner)
	if normalizedPlanRunner != normalizedMetaRunner {
		return fmt.Errorf("testPlan runner %q does not match test APK runner %q", planRunner, testMeta.InstrumentationRunner)
	}

	return nil
}

func expandRelativeClass(pkg, name string) string {
	if strings.HasPrefix(name, ".") && pkg != "" {
		return pkg + name
	}
	return name
}

func (a *AndroidPlatform) apkAnalyzerPath() string {
	if a.ApkAnalyzerPath != "" {
		return a.ApkAnalyzerPath
	}
	return "apkanalyzer"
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
	run           func(ctx context.Context, name string, args ...string) ([]byte, error)
}

func (i *IOSPhysicalPlatform) Available(ctx context.Context) error {
	out, err := i.exec(ctx, i.devicectlPath(), "devicectl", "list", "devices")
	if err != nil {
		return fmt.Errorf("devicectl not available (Xcode 15+ required): %w", err)
	}
	_ = out
	return nil
}

func (i *IOSPhysicalPlatform) VerifyBuild(_ context.Context, localName string) (BuildPaths, error) {
	extractDir := filepath.Join(i.BuildDir, localName)
	archivePath := filepath.Join(i.BuildDir, localName+".zip")
	entries, err := os.ReadDir(extractDir)
	if err != nil {
		return BuildPaths{}, fmt.Errorf("extracted build not found at %s: supply a buildURL for first-run provisioning", extractDir)
	}
	var appPaths, xctestrunPaths []string
	for _, e := range entries {
		name := e.Name()
		if strings.HasSuffix(name, ".app") && e.IsDir() {
			appPaths = append(appPaths, filepath.Join(extractDir, name))
		} else if strings.HasSuffix(name, ".xctestrun") && e.Type().IsRegular() {
			xctestrunPaths = append(xctestrunPaths, filepath.Join(extractDir, name))
		}
	}
	if len(appPaths) == 0 {
		return BuildPaths{}, fmt.Errorf("no .app bundle directory found in %s", extractDir)
	}
	if len(xctestrunPaths) == 0 {
		return BuildPaths{}, fmt.Errorf("no .xctestrun found in %s: build package must include a companion .xctestrun", extractDir)
	}
	if len(xctestrunPaths) > 1 {
		return BuildPaths{}, fmt.Errorf("ambiguous: %d .xctestrun files found in %s", len(xctestrunPaths), extractDir)
	}
	return BuildPaths{
		ArchivePath:  archivePath,
		TestPath:     xctestrunPaths[0],
		ExtractedDir: extractDir,
	}, nil
}

func (i *IOSPhysicalPlatform) Install(ctx context.Context, deviceID string, paths BuildPaths) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	out, err := i.exec(ctx, i.devicectlPath(), "devicectl", "device", "install", "app", "--device", deviceID, paths.AppPath)
	if err != nil {
		return fmt.Errorf("devicectl install failed on %s: %s: %w", deviceID, string(out), err)
	}
	return nil
}

var validIOSTestPlan = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9._-]*$`)

type xctestrunTarget struct {
	Name                     string
	TestHostBundleIdentifier string
	ProductModuleName        string
	TestBundlePath           string
	TestHostPath             string
	UITargetAppPath          string
	IsUITestBundle           bool
}

type iosVerifiedTarget struct {
	Name     string
	AppPaths []string
}

func parseXCTestRun(data []byte) ([]xctestrunTarget, error) {
	topDict, err := parsePlistTopDict(data)
	if err != nil {
		return nil, fmt.Errorf("parsing xctestrun plist: %w", err)
	}

	if configs, ok := topDict["TestConfigurations"]; ok {
		return parseFormat2Targets(configs)
	}
	return parseFormat1Targets(topDict)
}

func parseFormat1Targets(topDict map[string]interface{}) ([]xctestrunTarget, error) {
	var targets []xctestrunTarget
	for key, val := range topDict {
		if key == "__xctestrun_metadata__" || key == "TestPlan" || key == "CodeCoverageBuildableInfos" {
			continue
		}
		inner, ok := val.(map[string]interface{})
		if !ok {
			continue
		}
		t, err := dictToTarget(key, inner)
		if err != nil {
			return nil, err
		}
		targets = append(targets, t)
	}
	return targets, nil
}

func parseFormat2Targets(configsRaw interface{}) ([]xctestrunTarget, error) {
	configs, ok := configsRaw.([]interface{})
	if !ok {
		return nil, fmt.Errorf("TestConfigurations is not an array")
	}
	var targets []xctestrunTarget
	for _, c := range configs {
		configDict, ok := c.(map[string]interface{})
		if !ok {
			continue
		}
		testTargetsRaw, ok := configDict["TestTargets"]
		if !ok {
			continue
		}
		testTargets, ok := testTargetsRaw.([]interface{})
		if !ok {
			continue
		}
		for _, tt := range testTargets {
			ttDict, ok := tt.(map[string]interface{})
			if !ok {
				continue
			}
			name, _ := ttDict["BlueprintName"].(string)
			if name == "" {
				continue
			}
			t, err := dictToTarget(name, ttDict)
			if err != nil {
				return nil, err
			}
			targets = append(targets, t)
		}
	}
	return targets, nil
}

func dictToTarget(name string, d map[string]interface{}) (xctestrunTarget, error) {
	str := func(k string) (string, error) {
		v, ok := d[k]
		if !ok {
			return "", nil
		}
		s, ok := v.(string)
		if !ok {
			return "", fmt.Errorf("target %q field %s: expected string, got %T", name, k, v)
		}
		return s, nil
	}
	hostBundleID, err := str("TestHostBundleIdentifier")
	if err != nil {
		return xctestrunTarget{}, err
	}
	moduleName, err := str("ProductModuleName")
	if err != nil {
		return xctestrunTarget{}, err
	}
	bundlePath, err := str("TestBundlePath")
	if err != nil {
		return xctestrunTarget{}, err
	}
	hostPath, err := str("TestHostPath")
	if err != nil {
		return xctestrunTarget{}, err
	}
	uiTargetPath, err := str("UITargetAppPath")
	if err != nil {
		return xctestrunTarget{}, err
	}
	var isUI bool
	if v, ok := d["IsUITestBundle"]; ok {
		isUI, ok = v.(bool)
		if !ok {
			return xctestrunTarget{}, fmt.Errorf("target %q field IsUITestBundle: expected boolean, got %T", name, v)
		}
	}
	return xctestrunTarget{
		Name:                     name,
		TestHostBundleIdentifier: hostBundleID,
		ProductModuleName:        moduleName,
		TestBundlePath:           bundlePath,
		TestHostPath:             hostPath,
		UITargetAppPath:          uiTargetPath,
		IsUITestBundle:           isUI,
	}, nil
}

func parsePlistTopDict(data []byte) (map[string]interface{}, error) {
	dec := xml.NewDecoder(strings.NewReader(string(data)))
	for {
		tok, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("no top-level dict found in plist: %w", err)
		}
		if se, ok := tok.(xml.StartElement); ok && se.Name.Local == "dict" {
			m, err := parseDictMap(dec)
			if err != nil {
				return nil, fmt.Errorf("parsing top-level dict: %w", err)
			}
			return m, nil
		}
	}
}

func parseDictMap(dec *xml.Decoder) (map[string]interface{}, error) {
	m := make(map[string]interface{})
	expectValue := false
	var currentKey string
	for {
		tok, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("unexpected end of dict: %w", err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "key" && !expectValue {
				var s string
				if err := dec.DecodeElement(&s, &t); err != nil {
					return nil, fmt.Errorf("decoding dict key: %w", err)
				}
				if _, dup := m[s]; dup {
					return nil, fmt.Errorf("duplicate plist key %q", s)
				}
				currentKey = s
				expectValue = true
			} else if expectValue {
				v, err := parsePlistValue(dec, t)
				if err != nil {
					return nil, fmt.Errorf("parsing value for key %q: %w", currentKey, err)
				}
				m[currentKey] = v
				expectValue = false
			}
		case xml.EndElement:
			if t.Name.Local == "dict" {
				return m, nil
			}
		}
	}
}

func parsePlistValue(dec *xml.Decoder, se xml.StartElement) (interface{}, error) {
	switch se.Name.Local {
	case "string":
		var s string
		if err := dec.DecodeElement(&s, &se); err != nil {
			return nil, fmt.Errorf("decoding string: %w", err)
		}
		return s, nil
	case "integer":
		var s string
		if err := dec.DecodeElement(&s, &se); err != nil {
			return nil, fmt.Errorf("decoding integer: %w", err)
		}
		n, err := strconv.Atoi(s)
		if err != nil {
			return nil, fmt.Errorf("invalid integer %q: %w", s, err)
		}
		return n, nil
	case "true":
		dec.Skip()
		return true, nil
	case "false":
		dec.Skip()
		return false, nil
	case "dict":
		return parseDictMap(dec)
	case "array":
		return parsePlistArray(dec)
	default:
		dec.Skip()
		return nil, nil
	}
}

func parsePlistArray(dec *xml.Decoder) ([]interface{}, error) {
	var items []interface{}
	for {
		tok, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("unexpected end of array: %w", err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			v, err := parsePlistValue(dec, t)
			if err != nil {
				return nil, err
			}
			items = append(items, v)
		case xml.EndElement:
			if t.Name.Local == "array" {
				return items, nil
			}
		}
	}
}

func resolveTestRoot(path, extractDir string) string {
	return strings.ReplaceAll(path, "__TESTROOT__", extractDir)
}

func resolveTestHost(path, testHostDir string) string {
	return strings.ReplaceAll(path, "__TESTHOST__", testHostDir)
}

func insideDir(path, root string) bool {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	return !strings.HasPrefix(rel, "..") && rel != ".."
}

func (i *IOSPhysicalPlatform) verifyXCTestRunPackage(paths BuildPaths, testPlan string) (iosVerifiedTarget, error) {
	data, err := os.ReadFile(paths.TestPath)
	if err != nil {
		return iosVerifiedTarget{}, fmt.Errorf("reading xctestrun: %w", err)
	}
	targets, err := parseXCTestRun(data)
	if err != nil {
		return iosVerifiedTarget{}, err
	}
	if len(targets) == 0 {
		return iosVerifiedTarget{}, fmt.Errorf("xctestrun contains no test targets")
	}

	var matches []xctestrunTarget
	for _, t := range targets {
		if t.Name == testPlan || t.ProductModuleName == testPlan || t.TestHostBundleIdentifier == testPlan {
			matches = append(matches, t)
		}
	}
	if len(matches) == 0 {
		names := make([]string, len(targets))
		for j, t := range targets {
			names[j] = t.Name
		}
		return iosVerifiedTarget{}, fmt.Errorf("test target %q not found in xctestrun (targets: %s)", testPlan, strings.Join(names, ", "))
	}
	if len(matches) > 1 {
		names := make([]string, len(matches))
		for j, t := range matches {
			names[j] = t.Name
		}
		return iosVerifiedTarget{}, fmt.Errorf("ambiguous: %d targets match %q (%s)", len(matches), testPlan, strings.Join(names, ", "))
	}
	matched := &matches[0]
	if matched.TestBundlePath == "" {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q has no TestBundlePath", matched.Name)
	}
	if matched.TestHostPath == "" {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q has no TestHostPath", matched.Name)
	}
	if !validIOSTestPlan.MatchString(matched.Name) {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q has invalid name for use as -only-testing selector", matched.Name)
	}
	nameCount := 0
	for _, t := range targets {
		if t.Name == matched.Name {
			nameCount++
		}
	}
	if nameCount > 1 {
		return iosVerifiedTarget{}, fmt.Errorf("test target name %q appears in %d configurations; -only-testing cannot distinguish them", matched.Name, nameCount)
	}

	extractDir := paths.ExtractedDir

	resolvedHost := resolveTestRoot(matched.TestHostPath, extractDir)
	cleanHost := filepath.Clean(resolvedHost)
	if !insideDir(cleanHost, extractDir) {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q references host app %q outside extraction directory", matched.Name, matched.TestHostPath)
	}
	if !strings.HasSuffix(cleanHost, ".app") {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q host path %q is not a .app directory", matched.Name, filepath.Base(cleanHost))
	}
	info, err := os.Stat(cleanHost)
	if err != nil || !info.IsDir() {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q references host app %q which is missing from package", matched.Name, filepath.Base(matched.TestHostPath))
	}

	if matched.IsUITestBundle && matched.UITargetAppPath == "" {
		return iosVerifiedTarget{}, fmt.Errorf("UI test target %q has IsUITestBundle set but no UITargetAppPath", matched.Name)
	}

	var appPaths []string
	if matched.UITargetAppPath != "" {
		resolvedTarget := resolveTestRoot(matched.UITargetAppPath, extractDir)
		cleanTarget := filepath.Clean(resolvedTarget)
		if !insideDir(cleanTarget, extractDir) {
			return iosVerifiedTarget{}, fmt.Errorf("test target %q references UITargetAppPath %q outside extraction directory", matched.Name, matched.UITargetAppPath)
		}
		if !strings.HasSuffix(cleanTarget, ".app") {
			return iosVerifiedTarget{}, fmt.Errorf("test target %q UITargetAppPath %q is not a .app directory", matched.Name, filepath.Base(cleanTarget))
		}
		targetInfo, targetErr := os.Stat(cleanTarget)
		if targetErr != nil || !targetInfo.IsDir() {
			return iosVerifiedTarget{}, fmt.Errorf("test target %q references target app %q which is missing from package", matched.Name, filepath.Base(matched.UITargetAppPath))
		}
		if cleanTarget == cleanHost {
			return iosVerifiedTarget{}, fmt.Errorf("test target %q has same app for host and UITargetAppPath %q", matched.Name, filepath.Base(cleanTarget))
		}
		appPaths = append(appPaths, cleanTarget, cleanHost)
	} else {
		appPaths = append(appPaths, cleanHost)
	}

	bundlePath := resolveTestRoot(matched.TestBundlePath, extractDir)
	bundlePath = resolveTestHost(bundlePath, cleanHost)
	cleanBundle := filepath.Clean(bundlePath)
	if !insideDir(cleanBundle, extractDir) {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q references test bundle %q outside extraction directory", matched.Name, matched.TestBundlePath)
	}
	if !strings.HasSuffix(cleanBundle, ".xctest") {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q test bundle %q is not a .xctest directory", matched.Name, filepath.Base(cleanBundle))
	}
	bundleInfo, bundleErr := os.Stat(cleanBundle)
	if bundleErr != nil || !bundleInfo.IsDir() {
		return iosVerifiedTarget{}, fmt.Errorf("test target %q references test bundle %q which is missing from package", matched.Name, filepath.Base(matched.TestBundlePath))
	}

	return iosVerifiedTarget{Name: matched.Name, AppPaths: appPaths}, nil
}

func (i *IOSPhysicalPlatform) RunTest(ctx context.Context, deviceID, testPlan string, paths BuildPaths) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	resultBundle := filepath.Join(os.TempDir(), fmt.Sprintf("devicetest-%s-%d.xcresult", deviceID, time.Now().UnixNano()))

	xctestrunPath := paths.TestPath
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

	resultOut, err2 := i.exec(ctx, "xcrun", "xcresulttool", "get", "test-results", "summary", "--path", resultBundle)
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

type xcTestResultSummary struct {
	Result         string                 `json:"result"`
	Title          string                 `json:"title"`
	TotalTestCount int                    `json:"totalTestCount"`
	PassedTests    int                    `json:"passedTests"`
	FailedTests    int                    `json:"failedTests"`
	SkippedTests   int                    `json:"skippedTests"`
	Failures       []xcTestFailureSummary `json:"testFailures"`
}

type xcTestFailureSummary struct {
	TestName             string `json:"testName"`
	TargetName           string `json:"targetName"`
	FailureText          string `json:"failureText"`
	TestIdentifierString string `json:"testIdentifierString"`
}

func ParseXCResult(data []byte, logs string) (Result, error) {
	if len(data) == 0 {
		return Result{Passed: false, Summary: "empty xcresult data"}, nil
	}

	var summary xcTestResultSummary
	if err := json.Unmarshal(data, &summary); err != nil {
		return Result{Passed: false, Summary: "malformed xcresult", Logs: err.Error()}, nil
	}

	if summary.TotalTestCount == 0 {
		return Result{
			Passed:  false,
			Summary: "no tests executed (zero test count in xcresult)",
			Logs:    logs,
		}, nil
	}

	executed := summary.TotalTestCount - summary.SkippedTests
	if executed == 0 {
		return Result{
			Passed:  false,
			Summary: fmt.Sprintf("all %d tests were skipped", summary.TotalTestCount),
			Logs:    logs,
			Metrics: map[string]string{
				"tests":   fmt.Sprintf("%d", summary.TotalTestCount),
				"failed":  fmt.Sprintf("%d", summary.FailedTests),
				"skipped": fmt.Sprintf("%d", summary.SkippedTests),
			},
		}, nil
	}

	if summary.PassedTests < 0 || summary.FailedTests < 0 || summary.SkippedTests < 0 {
		return Result{Passed: false, Summary: "invalid negative test counts in xcresult", Logs: logs}, nil
	}
	if summary.PassedTests+summary.FailedTests+summary.SkippedTests != summary.TotalTestCount {
		return Result{
			Passed:  false,
			Summary: fmt.Sprintf("inconsistent test counts: %d passed + %d failed + %d skipped != %d total", summary.PassedTests, summary.FailedTests, summary.SkippedTests, summary.TotalTestCount),
			Logs:    logs,
		}, nil
	}
	if summary.Result == "Passed" && len(summary.Failures) > 0 {
		return Result{
			Passed:  false,
			Summary: fmt.Sprintf("result says Passed but %d test failures reported", len(summary.Failures)),
			Logs:    logs,
		}, nil
	}

	passed := summary.Result == "Passed" && summary.FailedTests == 0 && summary.SkippedTests == 0 && summary.PassedTests > 0
	s := fmt.Sprintf("%d tests, %d failed, %d skipped", summary.TotalTestCount, summary.FailedTests, summary.SkippedTests)
	if passed {
		s = fmt.Sprintf("all %d tests passed", summary.TotalTestCount)
	}

	return Result{
		Passed:  passed,
		Summary: s,
		Logs:    logs,
		Metrics: map[string]string{
			"tests":   fmt.Sprintf("%d", summary.TotalTestCount),
			"passed":  fmt.Sprintf("%d", summary.PassedTests),
			"failed":  fmt.Sprintf("%d", summary.FailedTests),
			"skipped": fmt.Sprintf("%d", summary.SkippedTests),
		},
	}, nil
}

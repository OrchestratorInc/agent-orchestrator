package devicetest

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type Platform interface {
	Available(ctx context.Context) error
	Install(ctx context.Context, deviceID, artifactPath string) error
	RunTest(ctx context.Context, deviceID, testPlan string) (Result, error)
}

type Result struct {
	Passed  bool              `json:"passed"`
	Summary string            `json:"summary"`
	Logs    string            `json:"logs,omitempty"`
	Metrics map[string]string `json:"metrics,omitempty"`
}

type Status struct {
	Running bool    `json:"running"`
	Result  *Result `json:"result,omitempty"`
}

type StartRequest struct {
	RequestID   string `json:"requestId"`
	Platform    string `json:"platform"`
	BuildRef    string `json:"buildRef"`
	TestPlan    string `json:"testPlan"`
	DataCapture string `json:"dataCapture"`
	DeviceID    string `json:"deviceId"`
}

type Runner struct {
	Android Platform
	IOS     Platform

	mu   sync.Mutex
	runs map[string]*run
}

type run struct {
	req    StartRequest
	done   chan struct{}
	result *Result
	err    error
}

func NewRunner(android, ios Platform) *Runner {
	return &Runner{
		Android: android,
		IOS:     ios,
		runs:    make(map[string]*run),
	}
}

func (r *Runner) StartTest(ctx context.Context, req StartRequest) (Status, error) {
	r.mu.Lock()
	if existing, ok := r.runs[req.RequestID]; ok {
		r.mu.Unlock()
		select {
		case <-existing.done:
			if existing.err != nil {
				return Status{}, existing.err
			}
			return Status{Result: existing.result}, nil
		default:
			return Status{Running: true}, nil
		}
	}

	p, err := r.platformFor(ctx, req.Platform)
	if err != nil {
		r.mu.Unlock()
		return Status{}, err
	}

	rn := &run{req: req, done: make(chan struct{})}
	r.runs[req.RequestID] = rn
	r.mu.Unlock()

	go func() {
		defer close(rn.done)
		result, err := p.RunTest(context.Background(), req.DeviceID, req.TestPlan)
		rn.result = &result
		rn.err = err
	}()

	return Status{Running: true}, nil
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
		if rn.err != nil {
			return Status{Result: &Result{Passed: false, Summary: rn.err.Error()}}, nil
		}
		return Status{Result: rn.result}, nil
	default:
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

type AndroidPlatform struct {
	ADBPath string
}

func (a *AndroidPlatform) Available(ctx context.Context) error {
	path := a.adbPath()
	out, err := exec.CommandContext(ctx, path, "version").CombinedOutput()
	if err != nil {
		return fmt.Errorf("adb not available: %w", err)
	}
	if !strings.Contains(string(out), "Android Debug Bridge") {
		return errors.New("unexpected adb version output")
	}
	return nil
}

func (a *AndroidPlatform) Install(ctx context.Context, deviceID, artifactPath string) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, a.adbPath(), "-s", deviceID, "install", "-r", artifactPath).CombinedOutput()
	if err != nil {
		return fmt.Errorf("adb install failed on %s: %s: %w", deviceID, string(out), err)
	}
	return nil
}

func (a *AndroidPlatform) RunTest(ctx context.Context, deviceID, testPlan string) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, a.adbPath(), "-s", deviceID, "shell", "am", "instrument", "-w", "-r", testPlan).CombinedOutput()
	logs := string(out)
	if err != nil {
		return Result{Passed: false, Summary: fmt.Sprintf("test execution failed: %v", err), Logs: logs}, nil
	}
	passed := strings.Contains(logs, "OK (") || strings.Contains(logs, "INSTRUMENTATION_CODE: -1")
	summary := "Tests completed"
	if !passed {
		summary = "Tests failed"
	}
	return Result{Passed: passed, Summary: summary, Logs: logs}, nil
}

func (a *AndroidPlatform) adbPath() string {
	if a.ADBPath != "" {
		return a.ADBPath
	}
	return "adb"
}

type IOSPhysicalPlatform struct {
	DevicectlPath string
}

func (i *IOSPhysicalPlatform) Available(ctx context.Context) error {
	path := i.devicectlPath()
	out, err := exec.CommandContext(ctx, path, "list", "devices").CombinedOutput()
	if err != nil {
		return fmt.Errorf("devicectl not available (Xcode 15+ required): %w", err)
	}
	_ = out
	return nil
}

func (i *IOSPhysicalPlatform) Install(ctx context.Context, deviceID, artifactPath string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, i.devicectlPath(), "device", "install", "app", "--device", deviceID, artifactPath).CombinedOutput()
	if err != nil {
		return fmt.Errorf("devicectl install failed on %s: %s: %w", deviceID, string(out), err)
	}
	return nil
}

func (i *IOSPhysicalPlatform) RunTest(ctx context.Context, deviceID, testPlan string) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	type xctestResult struct {
		Passed bool `json:"passed"`
	}

	out, err := exec.CommandContext(ctx, i.devicectlPath(), "device", "process", "launch",
		"--device", deviceID,
		"--terminate-existing",
		testPlan,
	).CombinedOutput()
	logs := string(out)
	if err != nil {
		return Result{Passed: false, Summary: fmt.Sprintf("devicectl launch failed: %v", err), Logs: logs}, nil
	}

	resultOut, err := exec.CommandContext(ctx, "xcresulttool", "get", "--format", "json", "--path", testPlan+".xcresult").CombinedOutput()
	if err != nil {
		return Result{Passed: false, Summary: "could not read xcresult", Logs: logs}, nil
	}
	var xc xctestResult
	_ = json.Unmarshal(resultOut, &xc)

	summary := "iOS tests completed"
	if !xc.Passed {
		summary = "iOS tests failed"
	}
	return Result{Passed: xc.Passed, Summary: summary, Logs: logs}, nil
}

func (i *IOSPhysicalPlatform) devicectlPath() string {
	if i.DevicectlPath != "" {
		return i.DevicectlPath
	}
	return "xcrun"
}

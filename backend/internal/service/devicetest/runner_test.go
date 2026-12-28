package devicetest

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type fakePlatform struct {
	available    error
	installErr   error
	runResult    Result
	runErr       error
	installedIDs []string
	testedIDs    []string
}

func (f *fakePlatform) Available(_ context.Context) error { return f.available }

func (f *fakePlatform) Install(_ context.Context, deviceID, _ string) error {
	f.installedIDs = append(f.installedIDs, deviceID)
	return f.installErr
}

func (f *fakePlatform) RunTest(_ context.Context, deviceID, _ string) (Result, error) {
	f.testedIDs = append(f.testedIDs, deviceID)
	return f.runResult, f.runErr
}

func TestStartAndPollAndroid(t *testing.T) {
	android := &fakePlatform{
		runResult: Result{Passed: true, Summary: "2 tests passed"},
	}
	r := NewRunner(android, nil)

	status, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-1",
		Platform:  "android",
		DeviceID:  "serial-ABC123",
		TestPlan:  "com.example.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Running {
		t.Fatal("expected running after start")
	}

	for i := 0; i < 50; i++ {
		status, err = r.PollTest(context.Background(), "req-1")
		if err != nil {
			t.Fatal(err)
		}
		if status.Result != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Result == nil {
		t.Fatal("expected result after poll")
	}
	if !status.Result.Passed || status.Result.Summary != "2 tests passed" {
		t.Fatalf("unexpected result: %+v", status.Result)
	}
	if len(android.testedIDs) != 1 || android.testedIDs[0] != "serial-ABC123" {
		t.Fatalf("android tested IDs = %v, want [serial-ABC123]", android.testedIDs)
	}
}

func TestStartAndPollIOS(t *testing.T) {
	ios := &fakePlatform{
		runResult: Result{Passed: false, Summary: "1 failure on iPhone 15"},
	}
	r := NewRunner(nil, ios)

	status, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-ios-1",
		Platform:  "ios",
		DeviceID:  "00008101-001A2B3C4D5E6F",
		TestPlan:  "com.example.UITests",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Running {
		t.Fatal("expected running")
	}

	for i := 0; i < 50; i++ {
		status, err = r.PollTest(context.Background(), "req-ios-1")
		if err != nil {
			t.Fatal(err)
		}
		if status.Result != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Result == nil {
		t.Fatal("expected result")
	}
	if status.Result.Passed {
		t.Fatal("expected failure")
	}
	if len(ios.testedIDs) != 1 || ios.testedIDs[0] != "00008101-001A2B3C4D5E6F" {
		t.Fatalf("ios tested IDs = %v, want physical UDID", ios.testedIDs)
	}
}

func TestPlatformUnavailable(t *testing.T) {
	android := &fakePlatform{
		available: errors.New("adb not found"),
	}
	r := NewRunner(android, nil)

	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-fail",
		Platform:  "android",
		DeviceID:  "serial-X",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for unavailable platform")
	}
	if got := err.Error(); got != "android unavailable: adb not found" {
		t.Fatalf("error = %q", got)
	}
}

func TestIOSUnavailable(t *testing.T) {
	ios := &fakePlatform{
		available: errors.New("devicectl not found (Xcode 15+ required)"),
	}
	r := NewRunner(nil, ios)

	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-ios-fail",
		Platform:  "ios",
		DeviceID:  "UDID-123",
		TestPlan:  "UITests",
	})
	if err == nil {
		t.Fatal("expected error for unavailable ios")
	}
	if got := err.Error(); got != "ios unavailable: devicectl not found (Xcode 15+ required)" {
		t.Fatalf("error = %q", got)
	}
}

func TestNilPlatform(t *testing.T) {
	r := NewRunner(nil, nil)

	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-nil",
		Platform:  "android",
		DeviceID:  "serial-X",
		TestPlan:  "com.test/runner",
	})
	if err == nil || err.Error() != "android device testing is not available on this host" {
		t.Fatalf("expected clear unavailability error, got: %v", err)
	}

	_, err = r.StartTest(context.Background(), StartRequest{
		RequestID: "req-nil-ios",
		Platform:  "ios",
		DeviceID:  "UDID-X",
		TestPlan:  "UITests",
	})
	if err == nil || err.Error() != "ios device testing is not available on this host" {
		t.Fatalf("expected clear unavailability error, got: %v", err)
	}
}

func TestUnsupportedPlatform(t *testing.T) {
	r := NewRunner(&fakePlatform{}, &fakePlatform{})

	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-bad",
		Platform:  "windows",
		DeviceID:  "device-1",
		TestPlan:  "test",
	})
	if err == nil || err.Error() != `unsupported platform "windows"` {
		t.Fatalf("expected unsupported platform error, got: %v", err)
	}
}

func TestIdempotentStart(t *testing.T) {
	android := &fakePlatform{
		runResult: Result{Passed: true, Summary: "ok"},
	}
	r := NewRunner(android, nil)

	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-idem",
		Platform:  "android",
		DeviceID:  "serial-1",
		TestPlan:  "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Wait for the first run to complete.
	for i := 0; i < 50; i++ {
		s, _ := r.PollTest(context.Background(), "req-idem")
		if s.Result != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	status, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "req-idem",
		Platform:  "android",
		DeviceID:  "serial-1",
		TestPlan:  "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if status.Result == nil {
		t.Fatal("idempotent start of completed test should return result")
	}
	if len(android.testedIDs) != 1 {
		t.Fatalf("test ran %d times, want exactly 1", len(android.testedIDs))
	}
}

func TestPollUnknownRequest(t *testing.T) {
	r := NewRunner(&fakePlatform{}, &fakePlatform{})

	_, err := r.PollTest(context.Background(), "nonexistent")
	if err == nil || err.Error() != "unknown test request" {
		t.Fatalf("expected unknown request error, got: %v", err)
	}
}

func TestTwoDistinctRunsIsolated(t *testing.T) {
	android := &fakePlatform{
		runResult: Result{Passed: true, Summary: "android ok"},
	}
	ios := &fakePlatform{
		runResult: Result{Passed: false, Summary: "ios failed"},
	}
	r := NewRunner(android, ios)

	_, _ = r.StartTest(context.Background(), StartRequest{
		RequestID: "req-a", Platform: "android", DeviceID: "serial-A", TestPlan: "android-test",
	})
	_, _ = r.StartTest(context.Background(), StartRequest{
		RequestID: "req-b", Platform: "ios", DeviceID: "UDID-B", TestPlan: "ios-test",
	})

	var statusA, statusB Status
	var errA, errB error
	for i := 0; i < 100; i++ {
		if statusA.Result == nil {
			statusA, errA = r.PollTest(context.Background(), "req-a")
		}
		if statusB.Result == nil {
			statusB, errB = r.PollTest(context.Background(), "req-b")
		}
		if statusA.Result != nil && statusB.Result != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if errA != nil || errB != nil {
		t.Fatalf("poll errors: a=%v, b=%v", errA, errB)
	}
	if statusA.Result == nil || statusB.Result == nil {
		t.Fatal("both should complete")
	}
	if !statusA.Result.Passed {
		t.Fatal("A should pass")
	}
	if statusB.Result.Passed {
		t.Fatal("B should fail")
	}
	if len(android.testedIDs) != 1 || android.testedIDs[0] != "serial-A" {
		t.Fatalf("android tested wrong device: %v", android.testedIDs)
	}
	if len(ios.testedIDs) != 1 || ios.testedIDs[0] != "UDID-B" {
		t.Fatalf("ios tested wrong device: %v", ios.testedIDs)
	}
}

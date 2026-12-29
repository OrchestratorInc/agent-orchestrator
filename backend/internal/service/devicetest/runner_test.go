package devicetest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func digestOf(data []byte) string {
	h := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(h[:])
}

type fakePlatform struct {
	available    error
	buildPath    string
	buildErr     error
	installErr   error
	runResult    Result
	runErr       error
	installedIDs []string
	testedIDs    []string
	installedArt []string
}

func (f *fakePlatform) Available(_ context.Context) error { return f.available }

func (f *fakePlatform) VerifyBuild(_ context.Context, buildRef string) (string, error) {
	if f.buildErr != nil {
		return "", f.buildErr
	}
	if f.buildPath != "" {
		return f.buildPath, nil
	}
	return "/builds/" + buildRef + ".apk", nil
}

func (f *fakePlatform) Install(_ context.Context, deviceID, artifact string) error {
	f.installedIDs = append(f.installedIDs, deviceID)
	f.installedArt = append(f.installedArt, artifact)
	return f.installErr
}

func (f *fakePlatform) RunTest(_ context.Context, deviceID, _ string) (Result, error) {
	f.testedIDs = append(f.testedIDs, deviceID)
	return f.runResult, f.runErr
}

func waitForResult(t *testing.T, r *Runner, reqID string) Status {
	t.Helper()
	for i := 0; i < 100; i++ {
		s, err := r.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatal(err)
		}
		if s.Result != nil {
			return s
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for result")
	return Status{}
}

func TestStartAndPollAndroid(t *testing.T) {
	android := &fakePlatform{
		runResult: Result{Passed: true, Summary: "2 tests passed"},
	}
	r := NewRunner(android, nil)

	status, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000001",
		Platform:  "android",
		DeviceID:  "serial-ABC123",
		BuildRef:  "pr-42-abc123",
		TestPlan:  "com.example.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Running {
		t.Fatal("expected running after start")
	}

	status = waitForResult(t, r, "00000000-0000-0000-0000-000000000001")
	if !status.Result.Passed || status.Result.Summary != "2 tests passed" {
		t.Fatalf("unexpected result: %+v", status.Result)
	}
	if len(android.testedIDs) != 1 || android.testedIDs[0] != "serial-ABC123" {
		t.Fatalf("android tested IDs = %v, want [serial-ABC123]", android.testedIDs)
	}
	if len(android.installedArt) != 1 || android.installedArt[0] != "/builds/build-00000000-0000-0000-0000-000000000001.apk" {
		t.Fatalf("installed artifacts = %v", android.installedArt)
	}
}

func TestStartAndPollIOS(t *testing.T) {
	ios := &fakePlatform{
		runResult: Result{Passed: false, Summary: "1 failure on iPhone 15"},
	}
	r := NewRunner(nil, ios)

	status, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000002",
		Platform:  "ios",
		DeviceID:  "00008101-001A2B3C4D5E6F",
		BuildRef:  "build-ios-99",
		TestPlan:  "com.example.UITests",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Running {
		t.Fatal("expected running")
	}

	status = waitForResult(t, r, "00000000-0000-0000-0000-000000000002")
	if status.Result.Passed {
		t.Fatal("expected failure")
	}
	if len(ios.testedIDs) != 1 || ios.testedIDs[0] != "00008101-001A2B3C4D5E6F" {
		t.Fatalf("ios tested IDs = %v, want physical UDID", ios.testedIDs)
	}
}

func TestBuildRefRequired(t *testing.T) {
	r := NewRunner(&fakePlatform{}, nil)
	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000003",
		Platform:  "android",
		DeviceID:  "serial-X",
		TestPlan:  "test",
	})
	if err == nil || err.Error() != "build reference is required" {
		t.Fatalf("expected build required error, got: %v", err)
	}
}

func TestBuildVerificationFailed(t *testing.T) {
	android := &fakePlatform{
		buildErr: errors.New("artifact not found for ref pr-999"),
	}
	r := NewRunner(android, nil)
	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000004",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "pr-999",
		TestPlan:  "test",
	})
	if err == nil {
		t.Fatal("expected error for missing build")
	}
	if got := err.Error(); got != "build verification failed: artifact not found for ref pr-999" {
		t.Fatalf("error = %q", got)
	}
}

func TestInstallFailureFails(t *testing.T) {
	android := &fakePlatform{
		installErr: errors.New("INSTALL_FAILED_INSUFFICIENT_STORAGE"),
		runResult:  Result{Passed: true, Summary: "should not reach"},
	}
	r := NewRunner(android, nil)
	_, _ = r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000005",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "test",
	})
	status := waitForResult(t, r, "00000000-0000-0000-0000-000000000005")
	if status.Result.Passed {
		t.Fatal("expected failure when install fails")
	}
	if len(android.testedIDs) != 0 {
		t.Fatal("RunTest should not have been called after install failure")
	}
}

func TestPlatformUnavailable(t *testing.T) {
	android := &fakePlatform{
		available: errors.New("adb not found"),
	}
	r := NewRunner(android, nil)
	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000006",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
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
		RequestID: "00000000-0000-0000-0000-000000000007",
		Platform:  "ios",
		DeviceID:  "UDID-123",
		BuildRef:  "build-1",
		TestPlan:  "UITests",
	})
	if err == nil {
		t.Fatal("expected error for unavailable ios")
	}
}

func TestNilPlatform(t *testing.T) {
	r := NewRunner(nil, nil)
	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000008",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
	})
	if err == nil || err.Error() != "android device testing is not available on this host" {
		t.Fatalf("expected clear unavailability error, got: %v", err)
	}
}

func TestUnsupportedPlatform(t *testing.T) {
	r := NewRunner(&fakePlatform{}, &fakePlatform{})
	_, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000009",
		Platform:  "windows",
		DeviceID:  "device-1",
		BuildRef:  "build-1",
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
	_, _ = r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000000a",
		Platform:  "android",
		DeviceID:  "serial-1",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
	})
	waitForResult(t, r, "00000000-0000-0000-0000-00000000000a")

	status, err := r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000000a",
		Platform:  "android",
		DeviceID:  "serial-1",
		BuildRef:  "build-1",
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
		RequestID: "00000000-0000-0000-0000-00000000000b", Platform: "android", DeviceID: "serial-A",
		BuildRef: "build-a", TestPlan: "android-test",
	})
	_, _ = r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000000c", Platform: "ios", DeviceID: "UDID-B",
		BuildRef: "build-b", TestPlan: "ios-test",
	})

	statusA := waitForResult(t, r, "00000000-0000-0000-0000-00000000000b")
	statusB := waitForResult(t, r, "00000000-0000-0000-0000-00000000000c")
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

func TestParseXCResultAllPassed(t *testing.T) {
	data := []byte(`{
		"actions": [{
			"actionResult": {
				"status": "succeeded",
				"metrics": {"testsCount": 12, "testsFailedCount": 0, "testsSkippedCount": 0}
			}
		}]
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if !r.Passed {
		t.Fatal("expected passed")
	}
	if r.Summary != "all 12 tests passed" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["tests"] != "12" || r.Metrics["failed"] != "0" {
		t.Fatalf("metrics = %v", r.Metrics)
	}
}

func TestParseXCResultWithFailures(t *testing.T) {
	data := []byte(`{
		"actions": [{
			"actionResult": {
				"status": "failed",
				"metrics": {"testsCount": 10, "testsFailedCount": 3, "testsSkippedCount": 1}
			}
		}]
	}`)
	r, err := ParseXCResult(data, "build log here")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("expected failure")
	}
	if r.Summary != "10 tests, 3 failed, 1 skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Logs != "build log here" {
		t.Fatalf("logs lost")
	}
}

func TestParseXCResultZeroTests(t *testing.T) {
	data := []byte(`{
		"actions": [{
			"actionResult": {
				"status": "succeeded",
				"metrics": {"testsCount": 0, "testsFailedCount": 0, "testsSkippedCount": 0}
			}
		}]
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("zero tests should not pass")
	}
	if r.Summary != "no tests executed (zero test count in xcresult)" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseXCResultNoActions(t *testing.T) {
	data := []byte(`{"actions": []}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("no actions should not pass")
	}
	if r.Summary != "xcresult contains no test actions" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseXCResultMalformed(t *testing.T) {
	r, err := ParseXCResult([]byte(`{not json`), "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("malformed should not pass")
	}
	if r.Summary == "" {
		t.Fatal("expected error summary")
	}
}

func TestParseXCResultEmpty(t *testing.T) {
	r, err := ParseXCResult(nil, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("empty should not pass")
	}
	if r.Summary != "empty xcresult data" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseXCResultPassedWithSkipped(t *testing.T) {
	data := []byte(`{
		"actions": [{
			"actionResult": {
				"status": "succeeded",
				"metrics": {"testsCount": 8, "testsFailedCount": 0, "testsSkippedCount": 2}
			}
		}]
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("skipped tests in a constrained run must not pass")
	}
	if r.Summary != "8 tests, 0 failed, 2 skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseXCResultMultipleActions(t *testing.T) {
	data := []byte(`{
		"actions": [
			{
				"actionResult": {
					"status": "succeeded",
					"metrics": {"testsCount": 5, "testsFailedCount": 0, "testsSkippedCount": 0}
				}
			},
			{
				"actionResult": {
					"status": "failed",
					"metrics": {"testsCount": 3, "testsFailedCount": 1, "testsSkippedCount": 0}
				}
			}
		]
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("second action failed, overall should fail")
	}
	if r.Summary != "8 tests, 1 failed, 0 skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseXCResultAllSkipped(t *testing.T) {
	data := []byte(`{
		"actions": [{
			"actionResult": {
				"status": "succeeded",
				"metrics": {"testsCount": 4, "testsFailedCount": 0, "testsSkippedCount": 4}
			}
		}]
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("all tests skipped must not produce PASS")
	}
	if r.Summary != "all 4 tests were skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["skipped"] != "4" {
		t.Fatalf("metrics = %v", r.Metrics)
	}
}

func TestParseXCResultUnrelatedPassRequestedSkipped(t *testing.T) {
	data := []byte(`{
		"actions": [{
			"actionResult": {
				"status": "succeeded",
				"metrics": {"testsCount": 3, "testsFailedCount": 0, "testsSkippedCount": 1}
			}
		}]
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("skipped tests in a constrained run must not produce PASS even when others pass")
	}
	if r.Summary != "3 tests, 0 failed, 1 skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func testHost(srvURL string) string {
	u, _ := url.Parse(srvURL)
	return u.Host
}

func tlsRunner(srv *httptest.Server, android, ios Platform) *Runner {
	r := NewRunner(android, ios)
	r.TrustedArtifactHost = testHost(srv.URL)
	r.HTTPClient = srv.Client()
	return r
}

func TestBuildProvisioningFromURL(t *testing.T) {
	apkContent := []byte("fake-apk-content-for-test")
	digest := digestOf(apkContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(apkContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-00000000000d",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "pr-100-abc",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/pr-100-abc.apk",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	artifact := filepath.Join(buildDir, "build-00000000-0000-0000-0000-00000000000d.apk")
	data, err := os.ReadFile(artifact)
	if err != nil {
		t.Fatalf("artifact not provisioned: %v", err)
	}
	if string(data) != string(apkContent) {
		t.Fatalf("artifact content mismatch: got %q", string(data))
	}
}

func TestBuildProvisioningMissingNoURL(t *testing.T) {
	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000000e",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "missing-build",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error when build artifact missing and no URL provided")
	}
	if got := err.Error(); !strings.Contains(got, "build artifact not found") {
		t.Fatalf("error = %q, want 'build artifact not found'", got)
	}
}

func TestBuildProvisioningSkipsExisting(t *testing.T) {
	content := []byte("pre-staged-artifact")
	digest := digestOf(content)
	buildDir := t.TempDir()
	artifact := filepath.Join(buildDir, "build-00000000-0000-0000-0000-00000000000f.apk")
	os.WriteFile(artifact, content, 0o644)

	fetched := false
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetched = true
		w.Write([]byte("should-not-be-fetched"))
	}))
	defer srv.Close()

	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-00000000000f",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "existing-build",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/existing-build.apk",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if fetched {
		t.Fatal("should not fetch when artifact already exists")
	}
	data, _ := os.ReadFile(artifact)
	if string(data) != "pre-staged-artifact" {
		t.Fatal("existing artifact was overwritten")
	}
}

func TestBuildDigestMismatchRejected(t *testing.T) {
	apkContent := []byte("correct-artifact")
	wrongDigest := "sha256:0000000000000000000000000000000000000000000000000000000000000000"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(apkContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000010",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "tampered-build",
		BuildDigest: wrongDigest,
		BuildURL:    srv.URL + "/builds/tampered-build.apk",
		TestPlan:    "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for digest mismatch")
	}
	if !strings.Contains(err.Error(), "expected sha256:") {
		t.Fatalf("error = %q, want digest verification failure", err.Error())
	}
	if _, statErr := os.Stat(filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000010.apk")); statErr == nil {
		t.Fatal("mismatched artifact should have been removed")
	}
}

func TestBuildDigestMismatchOnCachedArtifact(t *testing.T) {
	staleContent := []byte("stale-or-corrupted-artifact")
	correctDigest := digestOf([]byte("expected-content"))
	buildDir := t.TempDir()
	os.WriteFile(filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000011.apk"), staleContent, 0o644)

	android := &AndroidPlatform{BuildDir: buildDir}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000011",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "stale-build",
		BuildDigest: correctDigest,
		TestPlan:    "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for stale cached artifact with wrong digest")
	}
	if !strings.Contains(err.Error(), "build digest mismatch") {
		t.Fatalf("error = %q, want build digest mismatch", err.Error())
	}
}

func TestBuildURLRedactedInErrors(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	signedURL := srv.URL + "/builds/secret.apk?token=supersecret&sig=abc123"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000012",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "secret-build",
		BuildURL:  signedURL,
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error")
	}
	if strings.Contains(err.Error(), "supersecret") {
		t.Fatalf("signed URL leaked in error: %s", err.Error())
	}
	if strings.Contains(err.Error(), "sig=abc123") {
		t.Fatalf("signed URL query leaked in error: %s", err.Error())
	}
	if !strings.Contains(err.Error(), "<redacted>") {
		t.Fatalf("error should contain redacted URL, got: %s", err.Error())
	}
}

func TestBuildURLSchemeRejected(t *testing.T) {
	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := NewRunner(android, nil)
	runner.TrustedArtifactHost = "artifacts.example.com"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000013",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		BuildURL:  "file:///etc/passwd",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for file:// URL scheme")
	}
	if !strings.Contains(err.Error(), "scheme") {
		t.Fatalf("error = %q, want scheme validation error", err.Error())
	}
}

func TestInvalidRequestIDRejected(t *testing.T) {
	r := NewRunner(&fakePlatform{}, nil)
	for _, id := range []string{
		"../etc/passwd",
		"foo/bar",
		"not-a-uuid",
		"00000000-0000-0000-0000-00000000000g",
		"",
	} {
		_, err := r.StartTest(context.Background(), StartRequest{
			RequestID: id,
			Platform:  "android",
			DeviceID:  "serial-X",
			BuildRef:  "some-build",
			TestPlan:  "com.test/runner",
		})
		if err == nil {
			t.Fatalf("expected error for request ID %q", id)
		}
		if id != "" && !strings.Contains(err.Error(), "invalid request ID format") {
			t.Fatalf("request ID %q: error = %q, want 'invalid request ID format'", id, err.Error())
		}
	}
}

func TestNestedArtifactPathWithOpaqueLocalName(t *testing.T) {
	apkContent := []byte("nested-path-artifact")
	digest := digestOf(apkContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(apkContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000020",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "builds/subdir/my-app.apk",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/artifacts/builds/subdir/my-app.apk",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	artifact := filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000020.apk")
	data, err := os.ReadFile(artifact)
	if err != nil {
		t.Fatalf("artifact not provisioned: %v", err)
	}
	if string(data) != string(apkContent) {
		t.Fatal("artifact content mismatch")
	}
}

func TestBuildURLRedirectToDifferentHostRejected(t *testing.T) {
	evilServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach evil server")
	}))
	defer evilServer.Close()

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilServer.URL+"/evil.apk", http.StatusFound)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000021",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-safe",
		BuildURL:  srv.URL + "/builds/safe.apk",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for redirect to different host")
	}
	if !strings.Contains(err.Error(), "redirect to untrusted host") {
		t.Fatalf("error = %q, want redirect to untrusted host", err.Error())
	}
}

func TestUntrustedArtifactOriginRejected(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach untrusted server")
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := NewRunner(android, nil)
	runner.TrustedArtifactHost = "trusted-artifacts.example.com"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000040",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		BuildURL:  srv.URL + "/builds/evil.apk",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for untrusted artifact origin")
	}
	if !strings.Contains(err.Error(), "not the trusted artifact origin") {
		t.Fatalf("error = %q, want trusted artifact origin rejection", err.Error())
	}
}

func TestTrustedArtifactOriginAllowed(t *testing.T) {
	apkContent := []byte("trusted-origin-artifact")
	digest := digestOf(apkContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("X-Amz-Signature") != "presigned-sig" {
			t.Fatal("presigned signature should be preserved")
		}
		w.Write(apkContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000041",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.apk?X-Amz-Signature=presigned-sig&X-Amz-Credential=abc",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatalf("trusted origin should be allowed: %v", err)
	}
}

func TestEscapedS3ObjectKeyPreserved(t *testing.T) {
	apkContent := []byte("escaped-key-artifact")
	digest := digestOf(apkContent)
	var gotRequestURI string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotRequestURI = r.RequestURI
		w.Write(apkContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	escapedPath := "/orgs/org-1/sessions/sess%2Fone/artifacts/build.apk"
	fullURL := srv.URL + escapedPath + "?X-Amz-Signature=sig123&X-Amz-Credential=cred"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000042",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		BuildURL:    fullURL,
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatalf("escaped key URL should work: %v", err)
	}
	wantURI := escapedPath + "?X-Amz-Signature=sig123&X-Amz-Credential=cred"
	if gotRequestURI != wantURI {
		t.Fatalf("outgoing RequestURI = %q, want %q", gotRequestURI, wantURI)
	}
}

func TestAbsentTrustedArtifactHostRejectsDownload(t *testing.T) {
	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000043",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		BuildURL:  "https://s3.amazonaws.com/bucket/app.apk",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error when TrustedArtifactHost is not configured")
	}
	if !strings.Contains(err.Error(), "no trusted artifact host configured") {
		t.Fatalf("error = %q, want trusted artifact host not configured", err.Error())
	}
}

type blockingPlatform struct {
	installStarted chan struct{}
	testStarted    chan struct{}
	ctxDone        chan struct{}
}

func (b *blockingPlatform) Available(_ context.Context) error { return nil }
func (b *blockingPlatform) VerifyBuild(_ context.Context, name string) (string, error) {
	return "/builds/" + name + ".apk", nil
}
func (b *blockingPlatform) Install(ctx context.Context, _, _ string) error {
	if b.installStarted != nil {
		close(b.installStarted)
	}
	<-ctx.Done()
	if b.ctxDone != nil {
		close(b.ctxDone)
	}
	return ctx.Err()
}
func (b *blockingPlatform) RunTest(ctx context.Context, _, _ string) (Result, error) {
	if b.testStarted != nil {
		close(b.testStarted)
	}
	<-ctx.Done()
	return Result{}, ctx.Err()
}

func TestCancelDuringBlockedInstall(t *testing.T) {
	bp := &blockingPlatform{
		installStarted: make(chan struct{}),
		ctxDone:        make(chan struct{}),
	}
	runner := NewRunner(bp, nil)

	reqID := "00000000-0000-0000-0000-000000000030"
	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Running {
		t.Fatal("expected running")
	}

	<-bp.installStarted
	runner.CancelTest(reqID)
	<-bp.ctxDone

	status = waitForResult(t, runner, reqID)
	if !status.Cancelled {
		t.Fatal("expected cancelled status")
	}
	if status.Result == nil || status.Result.Passed {
		t.Fatal("cancelled test should not pass")
	}
	if !strings.Contains(status.Result.Summary, "cancelled") {
		t.Fatalf("summary = %q, want 'cancelled'", status.Result.Summary)
	}
}

func TestExpiryStopsRunningTest(t *testing.T) {
	bp := &blockingPlatform{
		installStarted: make(chan struct{}),
		ctxDone:        make(chan struct{}),
	}
	runner := NewRunner(bp, nil)

	reqID := "00000000-0000-0000-0000-000000000031"
	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
		ExpiresAt: time.Now().Add(100 * time.Millisecond),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Running {
		t.Fatal("expected running")
	}

	<-bp.installStarted
	<-bp.ctxDone

	status = waitForResult(t, runner, reqID)
	if !status.Cancelled {
		t.Fatal("expected cancelled on expiry")
	}
	if status.Result == nil || status.Result.Passed {
		t.Fatal("expired test should not pass")
	}
}

func TestLateStartAfterExpiry(t *testing.T) {
	runner := NewRunner(&fakePlatform{}, nil)

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000032",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
		ExpiresAt: time.Now().Add(-1 * time.Second),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Cancelled {
		t.Fatal("expected cancelled for expired start")
	}
	if status.Result == nil || status.Result.Passed {
		t.Fatal("expired start should not pass")
	}
	if !strings.Contains(status.Result.Summary, "expired before start") {
		t.Fatalf("summary = %q, want 'expired before start'", status.Result.Summary)
	}
}

func TestCancelUnknownRequestIsNoop(t *testing.T) {
	runner := NewRunner(&fakePlatform{}, nil)
	runner.CancelTest("00000000-0000-0000-0000-000000000099")
}

func TestCancelledStatusOnPollBeforeComplete(t *testing.T) {
	bp := &blockingPlatform{
		installStarted: make(chan struct{}),
	}
	runner := NewRunner(bp, nil)

	reqID := "00000000-0000-0000-0000-000000000033"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	<-bp.installStarted
	runner.CancelTest(reqID)

	status, err := runner.PollTest(context.Background(), reqID)
	if err != nil {
		t.Fatal(err)
	}
	if !status.Cancelled {
		t.Fatal("poll should report cancelled before completion")
	}
	if !status.Running {
		t.Fatal("should still be running until goroutine finishes")
	}
}

func TestCancelOneRunWhileAnotherDownloadStalled(t *testing.T) {
	downloadStarted := make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(downloadStarted)
		<-r.Context().Done()
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	adbDir := t.TempDir()
	adbScript := filepath.Join(adbDir, "adb")
	os.WriteFile(adbScript, []byte("#!/bin/sh\necho 'Android Debug Bridge version 1.0.41'\n"), 0o755)
	android := &AndroidPlatform{BuildDir: buildDir, ADBPath: adbScript}
	runner := tlsRunner(srv, android, nil)

	stalledID := "00000000-0000-0000-0000-000000000050"
	secondID := "00000000-0000-0000-0000-000000000051"
	os.WriteFile(filepath.Join(buildDir, "build-"+secondID+".apk"), []byte("pre-staged"), 0o644)

	type startResult struct {
		status Status
		err    error
	}
	done := make(chan startResult, 1)
	go func() {
		s, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: stalledID,
			Platform:  "android",
			DeviceID:  "serial-stall",
			BuildRef:  "stall-build",
			BuildURL:  srv.URL + "/builds/stall.apk",
			TestPlan:  "com.test/runner",
		})
		done <- startResult{s, err}
	}()

	select {
	case <-downloadStarted:
	case res := <-done:
		t.Fatalf("StartTest returned before download started: status=%+v err=%v", res.status, res.err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for download to start")
	}

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: secondID,
		Platform:  "android",
		DeviceID:  "serial-second",
		BuildRef:  "second-build",
		TestPlan:  "com.test/runner",
	})
	if err != nil {
		t.Fatalf("second StartTest must not block on stalled download: %v", err)
	}
	if !status.Running {
		t.Fatal("second run should be running")
	}

	result := waitForResult(t, runner, secondID)
	if result.Result == nil {
		t.Fatal("second run should complete while first download is stalled")
	}

	runner.CancelTest(stalledID)
}

func TestCancelDuringDownloadBeforeInstall(t *testing.T) {
	downloadStarted := make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(downloadStarted)
		<-r.Context().Done()
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	adbDir := t.TempDir()
	adbScript := filepath.Join(adbDir, "adb")
	os.WriteFile(adbScript, []byte("#!/bin/sh\necho 'Android Debug Bridge version 1.0.41'\n"), 0o755)
	android := &AndroidPlatform{BuildDir: buildDir, ADBPath: adbScript}
	runner := tlsRunner(srv, android, nil)

	reqID := "00000000-0000-0000-0000-000000000052"
	type startResult struct {
		status Status
		err    error
	}
	done := make(chan startResult, 1)
	go func() {
		s, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID,
			Platform:  "android",
			DeviceID:  "serial-X",
			BuildRef:  "download-build",
			BuildURL:  srv.URL + "/builds/download.apk",
			TestPlan:  "com.test/runner",
			ExpiresAt: time.Now().Add(5 * time.Second),
		})
		done <- startResult{s, err}
	}()

	select {
	case <-downloadStarted:
	case res := <-done:
		t.Fatalf("StartTest returned before download started: status=%+v err=%v", res.status, res.err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for download to start")
	}

	runner.CancelTest(reqID)

	select {
	case res := <-done:
		if !res.status.Cancelled {
			t.Fatalf("expected cancelled status after cancel during download, got status=%+v err=%v", res.status, res.err)
		}
		if res.status.Result != nil && res.status.Result.Passed {
			t.Fatal("cancelled download should not pass")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for StartTest to return after cancel")
	}
}

func TestCancelBeforeStartRejectsLateStart(t *testing.T) {
	runner := NewRunner(&fakePlatform{runResult: Result{Passed: true, Summary: "should not run"}}, nil)
	reqID := "00000000-0000-0000-0000-000000000060"

	runner.CancelTest(reqID)

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Cancelled {
		t.Fatal("start after pre-cancel should report cancelled")
	}
	if status.Result == nil || status.Result.Passed {
		t.Fatal("pre-cancelled start should not pass")
	}
	if !strings.Contains(status.Result.Summary, "revoked before start") {
		t.Fatalf("summary = %q, want 'revoked before start'", status.Result.Summary)
	}
}

func TestCancelBeforeStartThenSecondStartWorks(t *testing.T) {
	runner := NewRunner(&fakePlatform{runResult: Result{Passed: true, Summary: "ok"}}, nil)
	reqID1 := "00000000-0000-0000-0000-000000000061"
	reqID2 := "00000000-0000-0000-0000-000000000062"

	runner.CancelTest(reqID1)

	status, _ := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID1, Platform: "android", DeviceID: "serial-X",
		BuildRef: "build-1", TestPlan: "com.test/runner",
	})
	if !status.Cancelled {
		t.Fatal("first request should be pre-cancelled")
	}

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID2, Platform: "android", DeviceID: "serial-X",
		BuildRef: "build-1", TestPlan: "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if status.Cancelled {
		t.Fatal("second unrelated request should not be cancelled")
	}
	if !status.Running {
		t.Fatal("second request should be running")
	}
}

func TestDuplicateStartsForSameIDStayCancelled(t *testing.T) {
	fp := &fakePlatform{runResult: Result{Passed: true, Summary: "should not run"}}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000063"

	runner.CancelTest(reqID)

	for i := 0; i < 3; i++ {
		status, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if err != nil {
			t.Fatalf("attempt %d: unexpected error: %v", i, err)
		}
		if !status.Cancelled {
			t.Fatalf("attempt %d: expected cancelled", i)
		}
	}
	if len(fp.installedIDs) != 0 {
		t.Fatalf("expected zero installs, got %d", len(fp.installedIDs))
	}
	if len(fp.testedIDs) != 0 {
		t.Fatalf("expected zero test runs, got %d", len(fp.testedIDs))
	}
}

func TestPrecancelWithExpiryRejectsUntilExpired(t *testing.T) {
	fp := &fakePlatform{runResult: Result{Passed: true, Summary: "ok"}}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000064"

	runner.CancelTestWithExpiry(reqID, time.Now().Add(100*time.Millisecond))

	status, _ := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID, Platform: "android", DeviceID: "serial-X",
		BuildRef: "build-1", TestPlan: "com.test/runner",
	})
	if !status.Cancelled {
		t.Fatal("start before expiry should be cancelled")
	}

	time.Sleep(150 * time.Millisecond)

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID, Platform: "android", DeviceID: "serial-X",
		BuildRef: "build-1", TestPlan: "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if status.Cancelled {
		t.Fatal("start after precancellation expiry should proceed")
	}
	if !status.Running {
		t.Fatal("expected running after expiry")
	}
}

func TestCancelDuringDownloadDuplicateStartStaysCancelled(t *testing.T) {
	downloadStarted := make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(downloadStarted)
		<-r.Context().Done()
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	adbDir := t.TempDir()
	adbScript := filepath.Join(adbDir, "adb")
	os.WriteFile(adbScript, []byte("#!/bin/sh\necho 'Android Debug Bridge version 1.0.41'\n"), 0o755)
	fp := &AndroidPlatform{BuildDir: buildDir, ADBPath: adbScript}
	runner := tlsRunner(srv, fp, nil)

	reqID := "00000000-0000-0000-0000-000000000065"
	type startResult struct {
		status Status
		err    error
	}
	done := make(chan startResult, 1)
	go func() {
		s, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", BuildURL: srv.URL + "/builds/app.apk",
			TestPlan: "com.test/runner", ExpiresAt: time.Now().Add(5 * time.Second),
		})
		done <- startResult{s, err}
	}()

	select {
	case <-downloadStarted:
	case res := <-done:
		t.Fatalf("StartTest returned before download started: status=%+v err=%v", res.status, res.err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for download to start")
	}

	runner.CancelTest(reqID)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for StartTest to return after cancel")
	}

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID, Platform: "android", DeviceID: "serial-X",
		BuildRef: "build-1", TestPlan: "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.Cancelled {
		t.Fatal("duplicate START after cancel-during-download must stay cancelled")
	}
}

func TestSweepPreservesUnexpiredAtCapacity(t *testing.T) {
	fp := &fakePlatform{}
	runner := NewRunner(fp, nil)

	expiry := time.Now().Add(time.Hour)
	for i := 0; i < 1500; i++ {
		id := fmt.Sprintf("00000000-0000-0000-0000-%012d", i)
		runner.CancelTestWithExpiry(id, expiry)
	}

	probeID := "00000000-0000-0000-0000-000000000042"
	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: probeID, Platform: "android", BuildRef: "b", DeviceID: "d", TestPlan: "t",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !status.Cancelled {
		t.Fatal("unexpired pre-cancel must still reject at capacity")
	}

	newID := "00000000-0000-0000-1111-000000000000"
	runner.CancelTestWithExpiry(newID, expiry)
	status, err = runner.StartTest(context.Background(), StartRequest{
		RequestID: newID, Platform: "android", BuildRef: "b", DeviceID: "d", TestPlan: "t",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !status.Cancelled {
		t.Fatal("new cancel at capacity must still take effect")
	}
}

func TestSweepRemovesExpiredEntries(t *testing.T) {
	fp := &fakePlatform{}
	runner := NewRunner(fp, nil)

	expiredID := "00000000-0000-0000-0000-000000000099"
	runner.CancelTestWithExpiry(expiredID, time.Now().Add(-time.Second))

	runner.CancelTestWithExpiry("00000000-0000-0000-0000-000000000100", time.Now().Add(time.Hour))

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: expiredID, Platform: "android", BuildRef: "b", DeviceID: "d", TestPlan: "t",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if status.Cancelled {
		t.Fatal("expired pre-cancel should not reject")
	}
}

func TestParseCaptureDefaults(t *testing.T) {
	m := parseCapture("")
	if !m["summary"] {
		t.Fatal("summary must always be included")
	}
	if m["logs"] || m["screenshots"] || m["metrics"] {
		t.Fatal("empty capture should only include summary")
	}
}

func TestParseCaptureSpecific(t *testing.T) {
	m := parseCapture("logs,screenshots")
	if !m["summary"] || !m["logs"] || !m["screenshots"] {
		t.Fatal("expected summary, logs, screenshots")
	}
	if m["metrics"] {
		t.Fatal("metrics should not be included")
	}
}

func TestParseCaptureRejectsUnknown(t *testing.T) {
	m := parseCapture("logs,shellaccess,screenshots")
	if m["shellaccess"] {
		t.Fatal("unknown capture mode should be rejected")
	}
	if !m["logs"] || !m["screenshots"] {
		t.Fatal("valid modes should still be accepted")
	}
}

func TestFilterResultTruncatesLogs(t *testing.T) {
	bigLogs := strings.Repeat("x", 300*1024)
	r := &Result{Passed: true, Summary: "ok", Logs: bigLogs, Metrics: map[string]string{"fps": "60"}}
	out := filterResult(r, map[string]bool{"summary": true, "logs": true})
	if len(out.Logs) > maxLogsBytes+100 {
		t.Fatalf("logs should be truncated, got %d bytes", len(out.Logs))
	}
	if out.Metrics != nil {
		t.Fatal("metrics should be stripped when not in capture set")
	}
}

func TestFilterResultNilSafe(t *testing.T) {
	if filterResult(nil, map[string]bool{"summary": true}) != nil {
		t.Fatal("nil result should return nil")
	}
}

func TestCaptureFilteringEndToEnd(t *testing.T) {
	fp := &fakePlatform{
		runResult: Result{
			Passed:    true,
			Summary:   "2 tests passed",
			Logs:      "verbose test output",
			Artifacts: []string{"screenshot.png"},
			Metrics:   map[string]string{"fps": "60"},
		},
	}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000070"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "screenshots",
	})
	if err != nil {
		t.Fatal(err)
	}

	result := waitForResult(t, runner, reqID)
	if result.Result.Summary != "2 tests passed" {
		t.Fatalf("summary should always be present, got: %q", result.Result.Summary)
	}
	if result.Result.Logs != "" {
		t.Fatal("logs should be stripped when not in capture set")
	}
	if len(result.Result.Artifacts) == 0 {
		t.Fatal("screenshots should be included")
	}
	if result.Result.Metrics != nil {
		t.Fatal("metrics should be stripped when not in capture set")
	}
}

func TestCaptureFilteringSummaryOnlyForFailure(t *testing.T) {
	fp := &fakePlatform{
		runResult: Result{
			Passed:  false,
			Summary: "1 test failed",
			Logs:    "FATAL: assertion error at line 42",
			Metrics: map[string]string{"crashes": "1"},
		},
	}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000071"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "",
	})
	if err != nil {
		t.Fatal(err)
	}

	result := waitForResult(t, runner, reqID)
	if result.Result.Summary != "1 test failed" {
		t.Fatalf("summary should be present for failures, got: %q", result.Result.Summary)
	}
	if result.Result.Logs != "" {
		t.Fatal("logs should be stripped with summary-only capture")
	}
	if result.Result.Metrics != nil {
		t.Fatal("metrics should be stripped with summary-only capture")
	}
}

func TestCaptureFilteringOnPoll(t *testing.T) {
	fp := &fakePlatform{
		runResult: Result{
			Passed:  true,
			Summary: "ok",
			Logs:    "debug output",
		},
	}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000072"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "",
	})
	if err != nil {
		t.Fatal(err)
	}

	result := waitForResult(t, runner, reqID)
	if result.Result.Logs != "" {
		t.Fatal("poll result should not contain logs with summary-only capture")
	}
}

func TestCaptureFilteringOnDuplicateStart(t *testing.T) {
	fp := &fakePlatform{
		runResult: Result{
			Passed:  true,
			Summary: "ok",
			Logs:    "verbose",
			Metrics: map[string]string{"time": "1s"},
		},
	}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000073"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "",
	})
	if err != nil {
		t.Fatal(err)
	}

	waitForResult(t, runner, reqID)

	status, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "",
	})
	if err != nil {
		t.Fatal(err)
	}
	if status.Result == nil {
		t.Fatal("duplicate START after completion should return result")
	}
	if status.Result.Logs != "" {
		t.Fatal("duplicate START result should not contain logs with summary-only capture")
	}
	if status.Result.Metrics != nil {
		t.Fatal("duplicate START result should not contain metrics with summary-only capture")
	}
}

func TestInstallErrorSummaryIsFixed(t *testing.T) {
	fp := &fakePlatform{
		installErr: errors.New("adb: error: failed to install /tmp/build.apk: Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"),
	}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000080"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "",
	})
	if err != nil {
		t.Fatal(err)
	}

	result := waitForResult(t, runner, reqID)
	if result.Result == nil {
		t.Fatal("expected result")
	}
	if strings.Contains(result.Result.Summary, "INSTALL_FAILED") {
		t.Fatalf("summary must not contain raw adb output, got: %q", result.Result.Summary)
	}
	if result.Result.Summary != "install failed" {
		t.Fatalf("summary = %q, want fixed 'install failed'", result.Result.Summary)
	}
}

func TestTestErrorSummaryIsFixed(t *testing.T) {
	fp := &fakePlatform{
		runErr: errors.New("INSTRUMENTATION_ABORTED: com.example.test/runner crashed with java.lang.OutOfMemoryError"),
	}
	runner := NewRunner(fp, nil)
	reqID := "00000000-0000-0000-0000-000000000081"

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		TestPlan:    "com.test/runner",
		DataCapture: "",
	})
	if err != nil {
		t.Fatal(err)
	}

	result := waitForResult(t, runner, reqID)
	if result.Result == nil {
		t.Fatal("expected result")
	}
	if strings.Contains(result.Result.Summary, "OutOfMemoryError") {
		t.Fatalf("summary must not contain raw error, got: %q", result.Result.Summary)
	}
	if result.Result.Summary != "test execution failed" {
		t.Fatalf("summary = %q, want fixed 'test execution failed'", result.Result.Summary)
	}
}

func TestRedactErrorStripsQueryParams(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{
			"transport error with signed URL",
			`Get "https://artifacts.example.com/builds/app.apk?X-Amz-Credential=AKIA1234&X-Amz-Signature=abc123": dial tcp: connection refused`,
			`Get "https://artifacts.example.com/builds/app.apk?<redacted>": dial tcp: connection refused`,
		},
		{
			"parse error with query",
			`parse "https://host/path?secret=s3cr3t": invalid control character in URL`,
			`parse "https://host/path?<redacted>": invalid control character in URL`,
		},
		{
			"no query string",
			`connection refused`,
			`connection refused`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := redactError(errors.New(tc.input))
			if got != tc.want {
				t.Errorf("redactError(%q)\n  got:  %q\n  want: %q", tc.input, got, tc.want)
			}
		})
	}
}

func TestBuildURLTransportErrorRedacted(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach handler")
	}))
	host := testHost(srv.URL)
	client := srv.Client()
	srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir}
	runner := NewRunner(android, nil)
	runner.TrustedArtifactHost = host
	runner.HTTPClient = client

	sentinelQuery := "X-Amz-Credential=SENTINEL_SECRET_KEY&X-Amz-Signature=deadbeef"
	signedURL := "https://" + host + "/builds/app.apk?" + sentinelQuery

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-000000000090",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		BuildURL:  signedURL,
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error from closed server")
	}
	if strings.Contains(err.Error(), "SENTINEL_SECRET_KEY") {
		t.Fatalf("signed credential leaked in transport error: %s", err.Error())
	}
	if strings.Contains(err.Error(), "deadbeef") {
		t.Fatalf("signed signature leaked in transport error: %s", err.Error())
	}
}

func TestValidateBuildURLParseErrorRedacted(t *testing.T) {
	badURL := "https://artifacts.example.com/builds/app.apk?secret=SENTINEL_VALUE" + string([]byte{0x7f})
	_, err := validateBuildURL(badURL, "artifacts.example.com")
	if err != nil && strings.Contains(err.Error(), "SENTINEL_VALUE") {
		t.Fatalf("query param leaked in parse error: %s", err.Error())
	}

	_, err = validateBuildURL("://bad?secret=SENTINEL_VALUE", "artifacts.example.com")
	if err == nil {
		t.Fatal("expected error from invalid URL")
	}
	if strings.Contains(err.Error(), "SENTINEL_VALUE") {
		t.Fatalf("query param leaked in parse error: %s", err.Error())
	}
}

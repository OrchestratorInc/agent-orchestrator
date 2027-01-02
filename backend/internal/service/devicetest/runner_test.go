package devicetest

import (
	"archive/zip"
	"bytes"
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
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func makeTestZip(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, content := range files {
		f, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		f.Write(content)
	}
	w.Close()
	return buf.Bytes()
}

func stageAndroidZip(t *testing.T, buildDir, localName string) string {
	t.Helper()
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("fake-app"),
		"test.apk": []byte("fake-test"),
	})
	os.MkdirAll(buildDir, 0o755)
	os.WriteFile(filepath.Join(buildDir, localName+".zip"), zipContent, 0o644)
	return digestOf(zipContent)
}

func appManifestXML(pkg string) string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?><manifest package="%s"></manifest>`, pkg)
}

func testManifestXML(pkg, targetPkg, runner string) string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?><manifest package="%s" xmlns:android="http://schemas.android.com/apk/res/android"><instrumentation android:name="%s" android:targetPackage="%s"/></manifest>`, pkg, runner, targetPkg)
}

func fakeApkAnalyzerScript(t *testing.T, appPkg, testPkg, targetPkg, runner string) string {
	t.Helper()
	appXML := appManifestXML(appPkg)
	testXML := testManifestXML(testPkg, targetPkg, runner)
	script := fmt.Sprintf(`#!/bin/sh
base=$(basename "$3")
case "$base" in
  *test*)
    printf '%%s' '%s'
    ;;
  *)
    printf '%%s' '%s'
    ;;
esac
`, testXML, appXML)
	path := filepath.Join(t.TempDir(), "apkanalyzer")
	os.WriteFile(path, []byte(script), 0o755)
	return path
}

func digestOf(data []byte) string {
	h := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(h[:])
}

type fakePlatform struct {
	available      error
	buildPaths     BuildPaths
	buildErr       error
	installErr     error
	runResult      Result
	runErr         error
	installedIDs   []string
	testedIDs      []string
	installedPaths []BuildPaths
}

func (f *fakePlatform) Available(_ context.Context) error { return f.available }

func (f *fakePlatform) VerifyBuild(_ context.Context, buildRef string) (BuildPaths, error) {
	if f.buildErr != nil {
		return BuildPaths{}, f.buildErr
	}
	if f.buildPaths.AppPath != "" {
		return f.buildPaths, nil
	}
	return BuildPaths{
		ArchivePath:  "/builds/" + buildRef + ".zip",
		AppPath:      "/builds/" + buildRef + "/app.apk",
		TestPath:     "/builds/" + buildRef + "/test.apk",
		ExtractedDir: "/builds/" + buildRef,
	}, nil
}

func (f *fakePlatform) Install(_ context.Context, deviceID string, paths BuildPaths) error {
	f.installedIDs = append(f.installedIDs, deviceID)
	f.installedPaths = append(f.installedPaths, paths)
	return f.installErr
}

func (f *fakePlatform) RunTest(_ context.Context, deviceID, _ string, _ BuildPaths) (Result, error) {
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
	if len(android.installedPaths) != 1 || android.installedPaths[0].AppPath != "/builds/build-00000000-0000-0000-0000-000000000001/app.apk" {
		t.Fatalf("installed paths = %v", android.installedPaths)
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
		TestPlan:  "com.example.test/runner",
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
		TestPlan:  "com.example.test/runner",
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
		TestPlan:  "com.example.test/runner",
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
		TestPlan:  "com.example.UITests",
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
		TestPlan:  "com.example.test/runner",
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
		BuildRef: "build-a", TestPlan: "com.example.android/runner",
	})
	_, _ = r.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000000c", Platform: "ios", DeviceID: "UDID-B",
		BuildRef: "build-b", TestPlan: "com.example.UITests",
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

func xcResultJSON(result string, total, passed, failed, skipped int) string {
	return fmt.Sprintf(`{"result":"%s","totalTestCount":%d,"passedTests":%d,"failedTests":%d,"skippedTests":%d,"title":"Test Summary","statistics":[],"testFailures":[]}`,
		result, total, passed, failed, skipped)
}

func xcResultJSONWithFailures(result string, total, passed, failed, skipped int, failures string) string {
	return fmt.Sprintf(`{"result":"%s","totalTestCount":%d,"passedTests":%d,"failedTests":%d,"skippedTests":%d,"title":"Test Summary","statistics":[],"testFailures":%s}`,
		result, total, passed, failed, skipped, failures)
}

func TestParseXCResultAllPassed(t *testing.T) {
	data := []byte(xcResultJSON("Passed", 12, 12, 0, 0))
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
	data := []byte(xcResultJSON("Failed", 10, 6, 3, 1))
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
	data := []byte(xcResultJSON("Passed", 0, 0, 0, 0))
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
	data := []byte(xcResultJSON("Passed", 8, 6, 0, 2))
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

func TestParseXCResultAllSkipped(t *testing.T) {
	data := []byte(xcResultJSON("Passed", 4, 0, 0, 4))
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
	data := []byte(xcResultJSON("Passed", 3, 2, 0, 1))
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

func TestParseXCResultInconsistentCounts(t *testing.T) {
	data := []byte(xcResultJSON("Passed", 10, 5, 3, 1))
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("inconsistent counts should not pass")
	}
	if !strings.Contains(r.Summary, "inconsistent") {
		t.Fatalf("summary = %q, want inconsistent", r.Summary)
	}
}

func TestParseXCResultPassedWithTestFailures(t *testing.T) {
	data := []byte(xcResultJSONWithFailures("Passed", 5, 5, 0, 0,
		`[{"testName":"fooTest()","targetName":"MyTests","failureText":"a != b","testIdentifierString":"MyTests/fooTest()"}]`))
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("result says Passed but testFailures is non-empty; should reject")
	}
	if !strings.Contains(r.Summary, "failures reported") {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseXCResultRepresentativeSuccess(t *testing.T) {
	data := []byte(`{
		"result": "Passed",
		"title": "Test - MyApp",
		"totalTestCount": 42,
		"passedTests": 42,
		"failedTests": 0,
		"skippedTests": 0,
		"expectedFailures": 0,
		"statistics": [{"title": "Duration", "subtitle": "1m 23s"}],
		"testFailures": [],
		"environmentDescription": "MyApp · Built with macOS 15.5",
		"topInsights": []
	}`)
	r, err := ParseXCResult(data, "")
	if err != nil {
		t.Fatal(err)
	}
	if !r.Passed {
		t.Fatalf("expected passed, summary = %q", r.Summary)
	}
	if r.Summary != "all 42 tests passed" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["passed"] != "42" {
		t.Fatalf("metrics = %v", r.Metrics)
	}
}

func TestParseXCResultRepresentativeFailure(t *testing.T) {
	data := []byte(`{
		"result": "Failed",
		"title": "Test - MyApp",
		"totalTestCount": 11,
		"passedTests": 10,
		"failedTests": 1,
		"skippedTests": 0,
		"expectedFailures": 0,
		"statistics": [],
		"testFailures": [
			{"testName":"fooTest()","targetName":"MyAppTests","failureText":"\"a\" == \"b\"","testIdentifier":14,"testIdentifierString":"FooTests/fooTest()"}
		],
		"environmentDescription": "MyApp · Built with macOS 15.5",
		"topInsights": []
	}`)
	r, err := ParseXCResult(data, "some logs")
	if err != nil {
		t.Fatal(err)
	}
	if r.Passed {
		t.Fatal("expected failure")
	}
	if r.Summary != "11 tests, 1 failed, 0 skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["failed"] != "1" || r.Metrics["passed"] != "10" {
		t.Fatalf("metrics = %v", r.Metrics)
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
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("fake-app-content"),
		"test.apk": []byte("fake-test-content"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-00000000000d",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "pr-100-abc",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/pr-100-abc.zip",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	localName := "build-00000000-0000-0000-0000-00000000000d"
	archive := filepath.Join(buildDir, localName+".zip")
	if _, err := os.Stat(archive); err != nil {
		t.Fatalf("archive not provisioned: %v", err)
	}
	appAPK := filepath.Join(buildDir, localName, "app.apk")
	data, err := os.ReadFile(appAPK)
	if err != nil {
		t.Fatalf("app APK not extracted: %v", err)
	}
	if string(data) != "fake-app-content" {
		t.Fatalf("app APK content mismatch: got %q", string(data))
	}
	testAPK := filepath.Join(buildDir, localName, "test.apk")
	data, err = os.ReadFile(testAPK)
	if err != nil {
		t.Fatalf("test APK not extracted: %v", err)
	}
	if string(data) != "fake-test-content" {
		t.Fatalf("test APK content mismatch: got %q", string(data))
	}
}

func TestBuildProvisioningMissingNoURL(t *testing.T) {
	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-00000000000e",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "missing-build",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		TestPlan:    "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error when build artifact missing and no URL provided")
	}
	if got := err.Error(); !strings.Contains(got, "no verified archive") {
		t.Fatalf("error = %q, want 'no verified archive'", got)
	}
}

func TestExtractedOnlyWithoutZIPCannotInstall(t *testing.T) {
	buildDir := t.TempDir()
	reqID := "00000000-0000-0000-0000-00000000000e"
	localName := "build-" + reqID
	extractDir := filepath.Join(buildDir, localName)
	os.MkdirAll(extractDir, 0o755)
	os.WriteFile(filepath.Join(extractDir, "app.apk"), []byte("leftover-app"), 0o644)
	os.WriteFile(filepath.Join(extractDir, "test.apk"), []byte("leftover-test"), 0o644)

	var installCount int
	android := &AndroidPlatform{BuildDir: buildDir, run: func(_ context.Context, name string, args ...string) ([]byte, error) {
		for _, a := range args {
			if a == "install" {
				installCount++
				return []byte("Success"), nil
			}
			if a == "version" {
				return []byte("Android Debug Bridge version 1.0.41"), nil
			}
		}
		return []byte("ok"), nil
	}}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "leftover",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		TestPlan:    "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for extracted-only without ZIP")
	}
	if !strings.Contains(err.Error(), "no verified archive") {
		t.Fatalf("error = %q, want 'no verified archive'", err.Error())
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs for extracted-only without ZIP, got %d", installCount)
	}
}

func TestNoZIPNoURLNoDigestWithLeftoverRejects(t *testing.T) {
	buildDir := t.TempDir()
	reqID := "00000000-0000-0000-0000-00000000000e"
	localName := "build-" + reqID
	extractDir := filepath.Join(buildDir, localName)
	os.MkdirAll(extractDir, 0o755)
	os.WriteFile(filepath.Join(extractDir, "app.apk"), []byte("leftover-app"), 0o644)
	os.WriteFile(filepath.Join(extractDir, "test.apk"), []byte("leftover-test"), 0o644)

	var installCount int
	android := &AndroidPlatform{BuildDir: buildDir, run: func(_ context.Context, name string, args ...string) ([]byte, error) {
		for _, a := range args {
			if a == "install" {
				installCount++
				return []byte("Success"), nil
			}
			if a == "version" {
				return []byte("Android Debug Bridge version 1.0.41"), nil
			}
		}
		return []byte("ok"), nil
	}}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "leftover",
		TestPlan:  "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for no ZIP, no URL, no digest with leftover extracted dir")
	}
	if !strings.Contains(err.Error(), "no verified archive") {
		t.Fatalf("error = %q, want 'no verified archive'", err.Error())
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
}

func TestBuildProvisioningSkipsExisting(t *testing.T) {
	buildDir := t.TempDir()
	localName := "build-00000000-0000-0000-0000-00000000000f"
	digest := stageAndroidZip(t, buildDir, localName)

	fetched := false
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetched = true
		w.Write([]byte("should-not-be-fetched"))
	}))
	defer srv.Close()

	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-00000000000f",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "existing-build",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/existing-build.zip",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if fetched {
		t.Fatal("should not fetch when artifact already exists")
	}
}

func TestBuildDigestMismatchRejected(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("correct-app"),
		"test.apk": []byte("correct-test"),
	})
	wrongDigest := "sha256:0000000000000000000000000000000000000000000000000000000000000000"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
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
		BuildURL:    srv.URL + "/builds/tampered-build.zip",
		TestPlan:    "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for digest mismatch")
	}
	if !strings.Contains(err.Error(), "expected sha256:") {
		t.Fatalf("error = %q, want digest verification failure", err.Error())
	}
	if _, statErr := os.Stat(filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000010.zip")); statErr == nil {
		t.Fatal("mismatched artifact should have been removed")
	}
}

func TestBuildDigestMismatchOnCachedArtifact(t *testing.T) {
	correctDigest := digestOf([]byte("expected-content"))
	buildDir := t.TempDir()
	localName := "build-00000000-0000-0000-0000-000000000011"
	stageAndroidZip(t, buildDir, localName)

	android := &AndroidPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "version" {
					return []byte("Android Debug Bridge version 1.0.41"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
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
	if !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("error = %q, want digest mismatch", err.Error())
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
		RequestID:   "00000000-0000-0000-0000-000000000012",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "secret-build",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		BuildURL:    signedURL,
		TestPlan:    "com.test/runner",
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
		RequestID:   "00000000-0000-0000-0000-000000000013",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		BuildURL:    "file:///etc/passwd",
		TestPlan:    "com.test/runner",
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
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("nested-app"),
		"test.apk": []byte("nested-test"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000020",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "builds/subdir/my-app.apk",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/artifacts/builds/subdir/my-app.zip",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	localName := "build-00000000-0000-0000-0000-000000000020"
	appAPK := filepath.Join(buildDir, localName, "app.apk")
	data, err := os.ReadFile(appAPK)
	if err != nil {
		t.Fatalf("app APK not extracted: %v", err)
	}
	if string(data) != "nested-app" {
		t.Fatal("app APK content mismatch")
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
		RequestID:   "00000000-0000-0000-0000-000000000021",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-safe",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		BuildURL:    srv.URL + "/builds/safe.apk",
		TestPlan:    "com.test/runner",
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
		RequestID:   "00000000-0000-0000-0000-000000000040",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		BuildURL:    srv.URL + "/builds/evil.apk",
		TestPlan:    "com.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for untrusted artifact origin")
	}
	if !strings.Contains(err.Error(), "not the trusted artifact origin") {
		t.Fatalf("error = %q, want trusted artifact origin rejection", err.Error())
	}
}

func TestTrustedArtifactOriginAllowed(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("trusted-app"),
		"test.apk": []byte("trusted-test"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("X-Amz-Signature") != "presigned-sig" {
			t.Fatal("presigned signature should be preserved")
		}
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-000000000041",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip?X-Amz-Signature=presigned-sig&X-Amz-Credential=abc",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatalf("trusted origin should be allowed: %v", err)
	}
}

func TestEscapedS3ObjectKeyPreserved(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("escaped-app"),
		"test.apk": []byte("escaped-test"),
	})
	digest := digestOf(zipContent)
	var gotRequestURI string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotRequestURI = r.RequestURI
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := tlsRunner(srv, android, nil)

	escapedPath := "/orgs/org-1/sessions/sess%2Fone/artifacts/build.zip"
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
		RequestID:   "00000000-0000-0000-0000-000000000043",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		BuildURL:    "https://s3.amazonaws.com/bucket/app.apk",
		TestPlan:    "com.test/runner",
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
func (b *blockingPlatform) VerifyBuild(_ context.Context, name string) (BuildPaths, error) {
	return BuildPaths{
		ArchivePath:  "/builds/" + name + ".zip",
		AppPath:      "/builds/" + name + "/app.apk",
		TestPath:     "/builds/" + name + "/test.apk",
		ExtractedDir: "/builds/" + name,
	}, nil
}
func (b *blockingPlatform) Install(ctx context.Context, _ string, _ BuildPaths) error {
	if b.installStarted != nil {
		close(b.installStarted)
	}
	<-ctx.Done()
	if b.ctxDone != nil {
		close(b.ctxDone)
	}
	return ctx.Err()
}
func (b *blockingPlatform) RunTest(ctx context.Context, _, _ string, _ BuildPaths) (Result, error) {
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
	android := &AndroidPlatform{BuildDir: buildDir, run: fakeManifestRun("com.app", "com.test", "com.app", "runner")}
	runner := tlsRunner(srv, android, nil)

	stalledID := "00000000-0000-0000-0000-000000000050"
	secondID := "00000000-0000-0000-0000-000000000051"
	secondDigest := stageAndroidZip(t, buildDir, "build-"+secondID)

	type startResult struct {
		status Status
		err    error
	}
	done := make(chan startResult, 1)
	go func() {
		s, err := runner.StartTest(context.Background(), StartRequest{
			RequestID:   stalledID,
			Platform:    "android",
			DeviceID:    "serial-stall",
			BuildRef:    "stall-build",
			BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
			BuildURL:    srv.URL + "/builds/stall.apk",
			TestPlan:    "com.test/runner",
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
		RequestID:   secondID,
		Platform:    "android",
		DeviceID:    "serial-second",
		BuildRef:    "second-build",
		BuildDigest: secondDigest,
		TestPlan:    "com.test/runner",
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
			RequestID:   reqID,
			Platform:    "android",
			DeviceID:    "serial-X",
			BuildRef:    "download-build",
			BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
			BuildURL:    srv.URL + "/builds/download.apk",
			TestPlan:    "com.test/runner",
			ExpiresAt:   time.Now().Add(5 * time.Second),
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
			BuildRef: "build-1", BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
			BuildURL: srv.URL + "/builds/app.apk",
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
		RequestID: probeID, Platform: "android", BuildRef: "b", DeviceID: "d", TestPlan: "com.test.runner",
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
		RequestID: newID, Platform: "android", BuildRef: "b", DeviceID: "d", TestPlan: "com.test.runner",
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
		RequestID: expiredID, Platform: "android", BuildRef: "b", DeviceID: "d", TestPlan: "com.test.runner",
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
		RequestID:   "00000000-0000-0000-0000-000000000090",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		BuildURL:    signedURL,
		TestPlan:    "com.test/runner",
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
	if !strings.Contains(err.Error(), "fetching build artifact") {
		t.Fatalf("expected fixed error message, got: %s", err.Error())
	}
}

func TestParseAndroidResultAllPassed(t *testing.T) {
	logs := `INSTRUMENTATION_STATUS: class=com.example.LoginTest
INSTRUMENTATION_STATUS: current=1
INSTRUMENTATION_STATUS: numtests=5
INSTRUMENTATION_STATUS: test=testLoginSuccess
INSTRUMENTATION_STATUS_CODE: 0

Test results for InstrumentationTestRunner=.....
Time: 3.456

OK (5 tests)


INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if !r.Passed {
		t.Fatal("expected passed")
	}
	if r.Summary != "all 5 tests passed" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["tests"] != "5" || r.Metrics["failed"] != "0" {
		t.Fatalf("metrics = %v", r.Metrics)
	}
}

func TestParseAndroidResultWithFailures(t *testing.T) {
	logs := `Tests run: 8, Failures: 2

FAILURES!!!

INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("expected failure")
	}
	if r.Summary != "8 tests, 2 failed" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["tests"] != "8" || r.Metrics["failed"] != "2" {
		t.Fatalf("metrics = %v", r.Metrics)
	}
}

func TestParseAndroidResultInstrumentationCodeMinusOneWithoutOK(t *testing.T) {
	logs := `INSTRUMENTATION_STATUS: id=InstrumentationTestRunner
INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("INSTRUMENTATION_CODE: -1 alone must not pass")
	}
	if r.Summary != "no passing test evidence in output" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultZeroTests(t *testing.T) {
	logs := `OK (0 tests)

INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("zero tests must not pass")
	}
	if r.Summary != "no tests executed (OK with zero count)" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultAborted(t *testing.T) {
	logs := `INSTRUMENTATION_ABORTED: com.example.test/runner`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("aborted must not pass")
	}
	if r.Summary != "instrumentation aborted" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultMalformed(t *testing.T) {
	r := ParseAndroidResult("random garbage output from device")
	if r.Passed {
		t.Fatal("malformed output must not pass")
	}
	if r.Summary != "no passing test evidence in output" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultEmpty(t *testing.T) {
	r := ParseAndroidResult("")
	if r.Passed {
		t.Fatal("empty output must not pass")
	}
	if r.Summary != "empty instrumentation output" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultAbortBeforeOK(t *testing.T) {
	logs := `INSTRUMENTATION_ABORTED: com.example.test/runner
OK (3 tests)
INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("abort takes precedence over OK")
	}
	if r.Summary != "instrumentation aborted" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultFailuresBeforeOK(t *testing.T) {
	logs := `Tests run: 5, Failures: 2

FAILURES!!!

OK (3 tests)

INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("FAILURES takes precedence over OK")
	}
	if r.Summary != "5 tests, 2 failed" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultOverflowCount(t *testing.T) {
	logs := `OK (99999999999 tests)

INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("overflow count must not pass")
	}
	if r.Summary != "unreasonable test count in output" {
		t.Fatalf("summary = %q", r.Summary)
	}
}

func TestParseAndroidResultSkippedOnly(t *testing.T) {
	logs := `Tests run: 4, Failures: 0, Errors: 0, Skipped: 4

OK (4 tests)

INSTRUMENTATION_CODE: -1`
	r := ParseAndroidResult(logs)
	if r.Passed {
		t.Fatal("all-skipped must not pass")
	}
	if r.Summary != "all 4 tests were skipped" {
		t.Fatalf("summary = %q", r.Summary)
	}
	if r.Metrics["skipped"] != "4" {
		t.Fatalf("metrics = %v", r.Metrics)
	}
}

func TestAndroidTestPlanValidation(t *testing.T) {
	for _, tc := range []struct {
		plan    string
		wantErr bool
	}{
		{"com.example.test/androidx.test.runner.AndroidJUnitRunner", false},
		{"com.example.test/.MyRunner", false},
		{"com.example.test", false},
		{"rm -rf /", true},
		{"com.test; echo pwned", true},
		{"../../../etc/passwd", true},
		{"/data/local/tmp/test.apk", true},
		{"", true},
	} {
		android := &fakePlatform{runResult: Result{Passed: true, Summary: "ok"}}
		r := NewRunner(android, nil)
		reqID := "00000000-0000-0000-0000-0000000000a0"
		_, err := r.StartTest(context.Background(), StartRequest{
			RequestID: reqID,
			Platform:  "android",
			DeviceID:  "serial-X",
			BuildRef:  "build-1",
			TestPlan:  tc.plan,
		})
		if tc.wantErr && err == nil {
			t.Errorf("plan %q: expected error", tc.plan)
		}
		if !tc.wantErr && err != nil {
			t.Errorf("plan %q: unexpected error: %v", tc.plan, err)
		}
		if !tc.wantErr {
			waitForResult(t, r, reqID)
		}
	}
}

func TestIOSTestPlanValidation(t *testing.T) {
	for _, tc := range []struct {
		plan    string
		wantErr bool
	}{
		{"com.example.UITests", false},
		{"com.example.app-tests", false},
		{"rm -rf /", true},
		{"/path/to/tests.xctestrun", true},
		{"../../../etc/passwd", true},
		{"", true},
		{"singleword", false},
		{"MyAppUITests", false},
	} {
		ios := &fakePlatform{runResult: Result{Passed: true, Summary: "ok"}}
		r := NewRunner(nil, ios)
		reqID := "00000000-0000-0000-0000-0000000000b0"
		_, err := r.StartTest(context.Background(), StartRequest{
			RequestID: reqID,
			Platform:  "ios",
			DeviceID:  "00008101-001A2B3C4D5E6F",
			BuildRef:  "build-1",
			TestPlan:  tc.plan,
		})
		if tc.wantErr && err == nil {
			t.Errorf("plan %q: expected error", tc.plan)
		}
		if !tc.wantErr && err != nil {
			t.Errorf("plan %q: unexpected error: %v", tc.plan, err)
		}
		if !tc.wantErr {
			waitForResult(t, r, reqID)
		}
	}
}

func TestAndroidInstallUsesTestFlag(t *testing.T) {
	var gotArgs []string
	android := &AndroidPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			if name != "adb" {
				return nil, nil
			}
			for _, a := range args {
				if a == "install" {
					gotArgs = args
					return []byte("Success"), nil
				}
			}
			return nil, nil
		},
	}
	err := android.Install(context.Background(), "serial-X", BuildPaths{AppPath: "/builds/app.apk", TestPath: "/builds/test.apk"})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, a := range gotArgs {
		if a == "-t" {
			found = true
		}
	}
	if !found {
		t.Fatalf("install args missing -t flag: %v", gotArgs)
	}
}

func TestIOSBuildArtifactExtension(t *testing.T) {
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	_, err := ios.VerifyBuild(context.Background(), "build-test")
	if err == nil {
		t.Fatal("expected error for missing extracted dir")
	}
	if !strings.Contains(err.Error(), "extracted build not found") {
		t.Fatalf("error should reference extracted build, got: %v", err)
	}
}

func TestIOSXctestrunRequired(t *testing.T) {
	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-test")
	appDir := filepath.Join(extractDir, "App.app")
	os.MkdirAll(appDir, 0o755)
	os.WriteFile(filepath.Join(appDir, "Info.plist"), []byte("<plist/>"), 0o644)
	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	_, err := ios.VerifyBuild(context.Background(), "build-test")
	if err == nil {
		t.Fatal("expected error for missing .xctestrun")
	}
	if !strings.Contains(err.Error(), ".xctestrun") {
		t.Fatalf("error should reference .xctestrun, got: %v", err)
	}
}

func TestIOSAppFileNotDirectoryRejected(t *testing.T) {
	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-test")
	os.MkdirAll(extractDir, 0o755)
	os.WriteFile(filepath.Join(extractDir, "App.app"), []byte("not a directory"), 0o644)
	os.WriteFile(filepath.Join(extractDir, "App.xctestrun"), []byte("xctestrun"), 0o644)
	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	_, err := ios.VerifyBuild(context.Background(), "build-test")
	if err == nil {
		t.Fatal("expected error when .app is a file, not a directory")
	}
	if !strings.Contains(err.Error(), ".app bundle directory") {
		t.Fatalf("error = %q, want .app bundle directory", err.Error())
	}
}

func TestIOSXctestrunRequestSpecific(t *testing.T) {
	buildDir := t.TempDir()
	for _, name := range []string{"build-req1", "build-req2"} {
		extractDir := filepath.Join(buildDir, name)
		appDir := filepath.Join(extractDir, "App.app")
		os.MkdirAll(appDir, 0o755)
		os.WriteFile(filepath.Join(appDir, "Info.plist"), []byte("<plist/>"), 0o644)
		os.WriteFile(filepath.Join(extractDir, "App.xctestrun"), []byte("xctestrun-"+name), 0o644)
	}

	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	paths1, err := ios.VerifyBuild(context.Background(), "build-req1")
	if err != nil {
		t.Fatal(err)
	}
	if paths1.TestPath != filepath.Join(buildDir, "build-req1", "App.xctestrun") {
		t.Fatalf("TestPath = %q, want req1-specific", paths1.TestPath)
	}
	paths2, err := ios.VerifyBuild(context.Background(), "build-req2")
	if err != nil {
		t.Fatal(err)
	}
	if paths2.TestPath != filepath.Join(buildDir, "build-req2", "App.xctestrun") {
		t.Fatalf("TestPath = %q, want req2-specific", paths2.TestPath)
	}
	if paths1.TestPath == paths2.TestPath {
		t.Fatal("two requests should have different xctestrun paths")
	}
}

func TestIOSXCTestRunPackageValidation(t *testing.T) {
	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-test")
	appDir := filepath.Join(extractDir, "MyApp.app")
	os.MkdirAll(appDir, 0o755)
	os.WriteFile(filepath.Join(appDir, "Info.plist"), []byte("<plist/>"), 0o644)
	testBundle := filepath.Join(extractDir, "MyAppUITests.xctest")
	os.MkdirAll(testBundle, 0o755)
	os.WriteFile(filepath.Join(testBundle, "Info.plist"), []byte("<plist/>"), 0o644)

	t.Run("valid target matches by name", func(t *testing.T) {
		plist := fakeXCTestRunPlist("MyApp", "MyAppUITests", "com.example.MyApp")
		os.WriteFile(filepath.Join(extractDir, "MyApp.xctestrun"), plist, 0o644)
		ios := &IOSPhysicalPlatform{BuildDir: buildDir}
		paths, _ := ios.VerifyBuild(context.Background(), "build-test")
		vt, err := ios.verifyXCTestRunPackage(paths, "MyAppUITests")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if vt.Name != "MyAppUITests" {
			t.Fatalf("resolved name = %q, want MyAppUITests", vt.Name)
		}
	})

	t.Run("valid target matches by bundle ID", func(t *testing.T) {
		plist := fakeXCTestRunPlist("MyApp", "MyAppUITests", "com.example.MyApp")
		os.WriteFile(filepath.Join(extractDir, "MyApp.xctestrun"), plist, 0o644)
		ios := &IOSPhysicalPlatform{BuildDir: buildDir}
		paths, _ := ios.VerifyBuild(context.Background(), "build-test")
		vt, err := ios.verifyXCTestRunPackage(paths, "com.example.MyApp")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if vt.Name != "MyAppUITests" {
			t.Fatalf("resolved name = %q, want MyAppUITests", vt.Name)
		}
	})

	t.Run("wrong target rejects", func(t *testing.T) {
		plist := fakeXCTestRunPlist("MyApp", "MyAppUITests", "com.example.MyApp")
		os.WriteFile(filepath.Join(extractDir, "MyApp.xctestrun"), plist, 0o644)
		ios := &IOSPhysicalPlatform{BuildDir: buildDir}
		paths, _ := ios.VerifyBuild(context.Background(), "build-test")
		_, err := ios.verifyXCTestRunPackage(paths, "com.other.WrongTests")
		if err == nil || !strings.Contains(err.Error(), "not found in xctestrun") {
			t.Fatalf("expected target-not-found error, got: %v", err)
		}
	})

	t.Run("missing host app rejects", func(t *testing.T) {
		plist := fakeXCTestRunPlist("WrongApp", "MyAppUITests", "com.example.MyApp")
		os.WriteFile(filepath.Join(extractDir, "MyApp.xctestrun"), plist, 0o644)
		ios := &IOSPhysicalPlatform{BuildDir: buildDir}
		paths, _ := ios.VerifyBuild(context.Background(), "build-test")
		_, err := ios.verifyXCTestRunPackage(paths, "MyAppUITests")
		if err == nil || !strings.Contains(err.Error(), "missing from package") {
			t.Fatalf("expected missing host app error, got: %v", err)
		}
	})

	t.Run("missing test bundle rejects", func(t *testing.T) {
		missingBuildDir := t.TempDir()
		missingExtract := filepath.Join(missingBuildDir, "build-missing")
		missingApp := filepath.Join(missingExtract, "MyApp.app")
		os.MkdirAll(missingApp, 0o755)
		os.WriteFile(filepath.Join(missingApp, "Info.plist"), []byte("<plist/>"), 0o644)
		plist := fakeXCTestRunPlist("MyApp", "MyAppUITests", "com.example.MyApp")
		os.WriteFile(filepath.Join(missingExtract, "MyApp.xctestrun"), plist, 0o644)
		ios := &IOSPhysicalPlatform{BuildDir: missingBuildDir}
		paths, _ := ios.VerifyBuild(context.Background(), "build-missing")
		_, err := ios.verifyXCTestRunPackage(paths, "MyAppUITests")
		if err == nil || !strings.Contains(err.Error(), "missing from package") {
			t.Fatalf("expected missing test bundle error, got: %v", err)
		}
	})
}

func TestIOSFormat2XCTestRun(t *testing.T) {
	format2Plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>TestPlan</key>
	<dict>
		<key>Name</key>
		<string>MyApp Tests</string>
		<key>IsDefault</key>
		<true/>
	</dict>
	<key>TestConfigurations</key>
	<array>
		<dict>
			<key>Name</key>
			<string>Test Scheme Action</string>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>BlueprintName</key>
					<string>MyAppUITests</string>
					<key>TestBundlePath</key>
					<string>__TESTROOT__/MyAppUITests.xctest</string>
					<key>TestHostPath</key>
					<string>__TESTROOT__/MyApp.app</string>
					<key>TestHostBundleIdentifier</key>
					<string>com.example.MyApp</string>
					<key>ProductModuleName</key>
					<string>MyAppUITests</string>
				</dict>
			</array>
		</dict>
	</array>
	<key>__xctestrun_metadata__</key>
	<dict>
		<key>FormatVersion</key>
		<integer>2</integer>
	</dict>
</dict>
</plist>`)

	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-fmt2")
	appDir := filepath.Join(extractDir, "MyApp.app")
	os.MkdirAll(appDir, 0o755)
	os.WriteFile(filepath.Join(appDir, "Info.plist"), []byte("<plist/>"), 0o644)
	testBundle := filepath.Join(extractDir, "MyAppUITests.xctest")
	os.MkdirAll(testBundle, 0o755)
	os.WriteFile(filepath.Join(testBundle, "Info.plist"), []byte("<plist/>"), 0o644)
	os.WriteFile(filepath.Join(extractDir, "MyApp.xctestrun"), format2Plist, 0o644)
	os.WriteFile(filepath.Join(buildDir, "build-fmt2.zip"), []byte("fake-zip"), 0o644)

	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	paths, err := ios.VerifyBuild(context.Background(), "build-fmt2")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("resolves target by name", func(t *testing.T) {
		vt, err := ios.verifyXCTestRunPackage(paths, "MyAppUITests")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if vt.Name != "MyAppUITests" {
			t.Fatalf("resolved = %q, want MyAppUITests", vt.Name)
		}
	})

	t.Run("resolves target by bundle ID", func(t *testing.T) {
		vt, err := ios.verifyXCTestRunPackage(paths, "com.example.MyApp")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if vt.Name != "MyAppUITests" {
			t.Fatalf("resolved = %q, want MyAppUITests", vt.Name)
		}
	})

	t.Run("rejects unknown target", func(t *testing.T) {
		_, err := ios.verifyXCTestRunPackage(paths, "com.other.Wrong")
		if err == nil || !strings.Contains(err.Error(), "not found in xctestrun") {
			t.Fatalf("expected not-found error, got: %v", err)
		}
	})
}

func TestIOSResolvedTargetInXcodebuildArgs(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":                    []byte("<plist/>"),
		"App.app/App":                           []byte("fake-binary"),
		"com.example.UITests.xctest/Info.plist": []byte("<plist/>"),
		"com.example.UITests.xctest/UITests":    []byte("fake-test-binary"),
		"App.xctestrun":                         fakeXCTestRunPlist("App", "com.example.UITests", "com.example.App"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var xcodebuildArgs []string
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			switch {
			case name == "xcodebuild":
				xcodebuildArgs = args
				return []byte("xcodebuild output"), nil
			case name == "xcrun" && len(args) > 0 && args[0] == "xcresulttool":
				return []byte(xcResultJSON("Passed", 3, 3, 0, 0)), nil
			default:
				return []byte("ok"), nil
			}
		},
	}
	runner := tlsRunner(srv, nil, ios)

	reqID := "00000000-0000-0000-0000-0000000000f5"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-resolve",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "com.example.App",
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForResult(t, runner, reqID)

	var onlyTesting string
	for _, arg := range xcodebuildArgs {
		if strings.HasPrefix(arg, "-only-testing:") {
			onlyTesting = strings.TrimPrefix(arg, "-only-testing:")
		}
	}
	if onlyTesting != "com.example.UITests" {
		t.Fatalf("-only-testing = %q, want resolved target com.example.UITests (not bundle ID com.example.App)", onlyTesting)
	}
}

func TestIOSMissingProductBlocksInstall(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist": []byte("<plist/>"),
		"App.app/App":        []byte("fake-binary"),
		"App.xctestrun":      fakeXCTestRunPlist("App", "com.example.UITests", "com.example.App"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installCount int
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)

	reqID := "00000000-0000-0000-0000-0000000000f6"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-no-xctest",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "com.example.UITests",
	})
	if err == nil || !strings.Contains(err.Error(), "missing from package") {
		t.Fatalf("expected missing product error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs with missing test bundle, got %d", installCount)
	}
}

func TestIOSMultipleAppBundlesAllowedForUITests(t *testing.T) {
	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-test")
	os.MkdirAll(filepath.Join(extractDir, "App.app"), 0o755)
	os.MkdirAll(filepath.Join(extractDir, "Runner.app"), 0o755)
	os.WriteFile(filepath.Join(extractDir, "App.xctestrun"), []byte("plist"), 0o644)
	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	paths, err := ios.VerifyBuild(context.Background(), "build-test")
	if err != nil {
		t.Fatalf("VerifyBuild should allow multiple .app dirs for UI test packages, got: %v", err)
	}
	if paths.AppPath != "" {
		t.Fatal("AppPath should be empty — verifyXCTestRunPackage selects the install paths")
	}
	if paths.ExtractedDir != extractDir {
		t.Fatalf("ExtractedDir = %q, want %q", paths.ExtractedDir, extractDir)
	}
}

func TestIOSAmbiguousTargetMatchRejected(t *testing.T) {
	ambiguousPlist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>TargetA</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.example.App</string>
		<key>ProductModuleName</key>
		<string>TargetA</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/TargetA.xctest</string>
		<key>TestHostPath</key>
		<string>__TESTROOT__/App.app</string>
	</dict>
	<key>TargetB</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.example.App</string>
		<key>ProductModuleName</key>
		<string>TargetB</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/TargetB.xctest</string>
		<key>TestHostPath</key>
		<string>__TESTROOT__/App.app</string>
	</dict>
</dict>
</plist>`)

	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":        []byte("<plist/>"),
		"App.app/App":               []byte("fake-binary"),
		"TargetA.xctest/Info.plist": []byte("<plist/>"),
		"TargetB.xctest/Info.plist": []byte("<plist/>"),
		"App.xctestrun":             ambiguousPlist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installCount int
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-0000000000f7",
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-ambig-target",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "com.example.App",
	})
	if err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("expected ambiguous target error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs with ambiguous target, got %d", installCount)
	}
}

func TestIOSMalformedXctestrunPlistRejected(t *testing.T) {
	malformedPlist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>MyTarget</key>
	<dict>
		<key>TestBundlePath</key>
		<!-- unclosed string element -->
		<string>__TESTROOT__/MyTarget.xctest`)

	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":         []byte("<plist/>"),
		"App.app/App":                []byte("fake-binary"),
		"MyTarget.xctest/Info.plist": []byte("<plist/>"),
		"App.xctestrun":              malformedPlist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installCount int
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-0000000000f8",
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-malformed-plist",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "MyTarget",
	})
	if err == nil || !strings.Contains(err.Error(), "plist") {
		t.Fatalf("expected plist parse error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs with malformed plist, got %d", installCount)
	}
}

func TestIOSOutOfPackageProductsRejected(t *testing.T) {
	outsideDir := t.TempDir()
	outsideXctest := filepath.Join(outsideDir, "Evil.xctest")
	os.MkdirAll(outsideXctest, 0o755)
	os.WriteFile(filepath.Join(outsideXctest, "Info.plist"), []byte("<plist/>"), 0o644)
	outsideApp := filepath.Join(outsideDir, "Evil.app")
	os.MkdirAll(outsideApp, 0o755)
	os.WriteFile(filepath.Join(outsideApp, "Info.plist"), []byte("<plist/>"), 0o644)

	escapePlist := []byte(fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>EvilTarget</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.evil.App</string>
		<key>ProductModuleName</key>
		<string>EvilTarget</string>
		<key>TestBundlePath</key>
		<string>%s</string>
		<key>TestHostPath</key>
		<string>%s</string>
	</dict>
</dict>
</plist>`, outsideXctest, outsideApp))

	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-escape")
	appDir := filepath.Join(extractDir, "App.app")
	os.MkdirAll(appDir, 0o755)
	os.WriteFile(filepath.Join(appDir, "Info.plist"), []byte("<plist/>"), 0o644)
	os.MkdirAll(filepath.Join(extractDir, "EvilTarget.xctest"), 0o755)
	os.WriteFile(filepath.Join(extractDir, "App.xctestrun"), escapePlist, 0o644)

	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	paths := BuildPaths{
		ExtractedDir: extractDir,
		AppPath:      filepath.Join(extractDir, "App.app"),
		TestPath:     filepath.Join(extractDir, "App.xctestrun"),
	}
	_, err := ios.verifyXCTestRunPackage(paths, "EvilTarget")
	if err == nil || !strings.Contains(err.Error(), "outside extraction directory") {
		t.Fatalf("expected outside extraction error, got: %v", err)
	}
}

func TestIOSDuplicatePlistKeysRejected(t *testing.T) {
	dupKeyPlist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>MyTarget</key>
	<dict>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/MyTarget.xctest</string>
	</dict>
	<key>MyTarget</key>
	<dict>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/Other.xctest</string>
	</dict>
</dict>
</plist>`)

	_, err := parseXCTestRun(dupKeyPlist)
	if err == nil || !strings.Contains(err.Error(), "duplicate") {
		t.Fatalf("expected duplicate key error, got: %v", err)
	}
}

func TestIOSUITestFormat2ThroughStartTest(t *testing.T) {
	plist := fakeUITestXCTestRunFormat2("MyAppUITests-Runner", "MyApp", "MyAppUITests", "com.example.MyApp")
	zipContent := makeTestZip(t, map[string][]byte{
		"MyApp.app/Info.plist":                                           []byte("<plist/>"),
		"MyApp.app/MyApp":                                                []byte("fake-binary"),
		"MyAppUITests-Runner.app/Info.plist":                             []byte("<plist/>"),
		"MyAppUITests-Runner.app/MyAppUITests-Runner":                    []byte("fake-runner"),
		"MyAppUITests-Runner.app/PlugIns/MyAppUITests.xctest/Info.plist": []byte("<plist/>"),
		"MyAppUITests-Runner.app/PlugIns/MyAppUITests.xctest/UITests":    []byte("fake-test"),
		"App.xctestrun":                                                  plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installedApps []string
	var xcodebuildArgs []string
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			switch {
			case name == "xcodebuild":
				xcodebuildArgs = args
				return []byte("xcodebuild output"), nil
			case name == "xcrun" && len(args) > 0 && args[0] == "xcresulttool":
				return []byte(xcResultJSON("Passed", 5, 5, 0, 0)), nil
			default:
				for i, a := range args {
					if a == "install" && i+2 < len(args) {
						installedApps = append(installedApps, args[len(args)-1])
						return []byte("ok"), nil
					}
				}
				return []byte("ok"), nil
			}
		},
	}
	runner := tlsRunner(srv, nil, ios)

	reqID := "00000000-0000-0000-0000-00000000a001"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-uitest",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "MyAppUITests",
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForResult(t, runner, reqID)

	if len(installedApps) != 2 {
		t.Fatalf("expected 2 app installs (target + runner), got %d: %v", len(installedApps), installedApps)
	}
	var hasTarget, hasRunner bool
	for _, app := range installedApps {
		if strings.HasSuffix(app, "MyApp.app") {
			hasTarget = true
		}
		if strings.HasSuffix(app, "MyAppUITests-Runner.app") {
			hasRunner = true
		}
	}
	if !hasTarget {
		t.Fatal("target app MyApp.app was not installed")
	}
	if !hasRunner {
		t.Fatal("runner app MyAppUITests-Runner.app was not installed")
	}

	var onlyTesting string
	for _, arg := range xcodebuildArgs {
		if strings.HasPrefix(arg, "-only-testing:") {
			onlyTesting = strings.TrimPrefix(arg, "-only-testing:")
		}
	}
	if onlyTesting != "MyAppUITests" {
		t.Fatalf("-only-testing = %q, want MyAppUITests", onlyTesting)
	}
}

func TestIOSUITestMissingTargetAppRejectsBeforeInstall(t *testing.T) {
	plist := fakeUITestXCTestRunFormat2("MyAppUITests-Runner", "MyApp", "MyAppUITests", "com.example.MyApp")
	zipContent := makeTestZip(t, map[string][]byte{
		"MyAppUITests-Runner.app/Info.plist":                             []byte("<plist/>"),
		"MyAppUITests-Runner.app/MyAppUITests-Runner":                    []byte("fake-runner"),
		"MyAppUITests-Runner.app/PlugIns/MyAppUITests.xctest/Info.plist": []byte("<plist/>"),
		"MyAppUITests-Runner.app/PlugIns/MyAppUITests.xctest/UITests":    []byte("fake-test"),
		"App.xctestrun": plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installCount int
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)

	reqID := "00000000-0000-0000-0000-00000000a002"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-no-target",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "MyAppUITests",
	})
	if err == nil || !strings.Contains(err.Error(), "missing from package") {
		t.Fatalf("expected missing target app error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs with missing target app, got %d", installCount)
	}
}

func TestIOSUITestMismatchedRunnerRejectsBeforeInstall(t *testing.T) {
	plist := fakeUITestXCTestRunFormat2("WrongRunner", "MyApp", "MyAppUITests", "com.example.MyApp")
	zipContent := makeTestZip(t, map[string][]byte{
		"MyApp.app/Info.plist":        []byte("<plist/>"),
		"MyApp.app/MyApp":             []byte("fake-binary"),
		"OtherRunner.app/Info.plist":  []byte("<plist/>"),
		"OtherRunner.app/OtherRunner": []byte("fake-runner"),
		"App.xctestrun":               plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installCount int
	buildDir := t.TempDir()
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)

	reqID := "00000000-0000-0000-0000-00000000a003"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "ios",
		DeviceID:    "UDID-X",
		BuildRef:    "build-wrong-runner",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "MyAppUITests",
	})
	if err == nil || !strings.Contains(err.Error(), "missing from package") {
		t.Fatalf("expected missing runner app error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs with missing runner, got %d", installCount)
	}
}

func TestIOSTestHostPlugInsResolution(t *testing.T) {
	buildDir := t.TempDir()
	extractDir := filepath.Join(buildDir, "build-plugins")
	runnerApp := filepath.Join(extractDir, "Runner.app")
	os.MkdirAll(runnerApp, 0o755)
	os.WriteFile(filepath.Join(runnerApp, "Info.plist"), []byte("<plist/>"), 0o644)
	targetApp := filepath.Join(extractDir, "MyApp.app")
	os.MkdirAll(targetApp, 0o755)
	os.WriteFile(filepath.Join(targetApp, "Info.plist"), []byte("<plist/>"), 0o644)
	pluginsBundle := filepath.Join(runnerApp, "PlugIns", "MyAppUITests.xctest")
	os.MkdirAll(pluginsBundle, 0o755)
	os.WriteFile(filepath.Join(pluginsBundle, "Info.plist"), []byte("<plist/>"), 0o644)

	plist := fakeUITestXCTestRunFormat2("Runner", "MyApp", "MyAppUITests", "com.example.MyApp")
	os.WriteFile(filepath.Join(extractDir, "App.xctestrun"), plist, 0o644)
	os.WriteFile(filepath.Join(buildDir, "build-plugins.zip"), []byte("fake-zip"), 0o644)

	ios := &IOSPhysicalPlatform{BuildDir: buildDir}
	paths, err := ios.VerifyBuild(context.Background(), "build-plugins")
	if err != nil {
		t.Fatal(err)
	}

	vt, err := ios.verifyXCTestRunPackage(paths, "MyAppUITests")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if vt.Name != "MyAppUITests" {
		t.Fatalf("resolved name = %q, want MyAppUITests", vt.Name)
	}
	if len(vt.AppPaths) != 2 {
		t.Fatalf("expected 2 app paths (target + runner), got %d: %v", len(vt.AppPaths), vt.AppPaths)
	}
	var hasTarget, hasRunner bool
	for _, p := range vt.AppPaths {
		if strings.HasSuffix(p, "MyApp.app") {
			hasTarget = true
		}
		if strings.HasSuffix(p, "Runner.app") {
			hasRunner = true
		}
	}
	if !hasTarget {
		t.Fatal("expected target app MyApp.app in AppPaths")
	}
	if !hasRunner {
		t.Fatal("expected runner app Runner.app in AppPaths")
	}
}

func TestIOSOmittedTestHostPathWithTwoAppsRejected(t *testing.T) {
	plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>MyTests</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.example.App</string>
		<key>ProductModuleName</key>
		<string>MyTests</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/MyTests.xctest</string>
	</dict>
</dict>
</plist>`)
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":        []byte("<plist/>"),
		"App.app/App":               []byte("fake"),
		"Runner.app/Info.plist":     []byte("<plist/>"),
		"Runner.app/Runner":         []byte("fake"),
		"MyTests.xctest/Info.plist": []byte("<plist/>"),
		"MyTests.xctest/Tests":      []byte("fake"),
		"App.xctestrun":             plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
	defer srv.Close()

	var installCount, runCount int
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
				if a == "test-without-building" {
					runCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000b001", Platform: "ios", DeviceID: "UDID-X",
		BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "MyTests",
	})
	if err == nil || !strings.Contains(err.Error(), "no TestHostPath") {
		t.Fatalf("expected no TestHostPath error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
	if runCount != 0 {
		t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
	}
}

func TestIOSSameHostAndUITargetRejected(t *testing.T) {
	plist := []byte(fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>TestConfigurations</key>
	<array>
		<dict>
			<key>Name</key>
			<string>Config</string>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>BlueprintName</key>
					<string>UITests</string>
					<key>TestHostBundleIdentifier</key>
					<string>com.example.App</string>
					<key>TestBundlePath</key>
					<string>__TESTROOT__/UITests.xctest</string>
					<key>TestHostPath</key>
					<string>__TESTROOT__/App.app</string>
					<key>UITargetAppPath</key>
					<string>__TESTROOT__/App.app</string>
				</dict>
			</array>
		</dict>
	</array>
</dict>
</plist>`))
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":        []byte("<plist/>"),
		"App.app/App":               []byte("fake"),
		"UITests.xctest/Info.plist": []byte("<plist/>"),
		"UITests.xctest/Tests":      []byte("fake"),
		"App.xctestrun":             plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
	defer srv.Close()

	var installCount, runCount int
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
				if a == "test-without-building" {
					runCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000b002", Platform: "ios", DeviceID: "UDID-X",
		BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "UITests",
	})
	if err == nil || !strings.Contains(err.Error(), "same app for host and UITargetAppPath") {
		t.Fatalf("expected same-app rejection, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
	if runCount != 0 {
		t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
	}
}

func TestIOSUITestBundleWithoutTargetAppRejected(t *testing.T) {
	plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>TestConfigurations</key>
	<array>
		<dict>
			<key>Name</key>
			<string>Config</string>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>BlueprintName</key>
					<string>UITests</string>
					<key>TestHostBundleIdentifier</key>
					<string>com.example.Runner</string>
					<key>TestBundlePath</key>
					<string>__TESTROOT__/UITests.xctest</string>
					<key>TestHostPath</key>
					<string>__TESTROOT__/Runner.app</string>
					<key>IsUITestBundle</key>
					<true/>
				</dict>
			</array>
		</dict>
	</array>
</dict>
</plist>`)
	zipContent := makeTestZip(t, map[string][]byte{
		"Runner.app/Info.plist":     []byte("<plist/>"),
		"Runner.app/Runner":         []byte("fake"),
		"Target.app/Info.plist":     []byte("<plist/>"),
		"Target.app/Target":         []byte("fake"),
		"UITests.xctest/Info.plist": []byte("<plist/>"),
		"UITests.xctest/Tests":      []byte("fake"),
		"App.xctestrun":             plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
	defer srv.Close()

	var installCount, runCount int
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
				if a == "test-without-building" {
					runCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000b005", Platform: "ios", DeviceID: "UDID-X",
		BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "UITests",
	})
	if err == nil || !strings.Contains(err.Error(), "IsUITestBundle set but no UITargetAppPath") {
		t.Fatalf("expected UI test bundle rejection, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
	if runCount != 0 {
		t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
	}
}

func TestIOSMalformedUIFieldTypesRejected(t *testing.T) {
	t.Run("IsUITestBundle as string", func(t *testing.T) {
		plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>UITests</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.example.Host</string>
		<key>ProductModuleName</key>
		<string>UITests</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/UITests.xctest</string>
		<key>TestHostPath</key>
		<string>__TESTROOT__/Runner.app</string>
		<key>IsUITestBundle</key>
		<string>true</string>
	</dict>
</dict>
</plist>`)
		zipContent := makeTestZip(t, map[string][]byte{
			"Runner.app/Info.plist":     []byte("<plist/>"),
			"Runner.app/Runner":         []byte("fake"),
			"UITests.xctest/Info.plist": []byte("<plist/>"),
			"UITests.xctest/Tests":      []byte("fake"),
			"App.xctestrun":             plist,
		})
		digest := digestOf(zipContent)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
		defer srv.Close()

		var installCount, runCount int
		ios := &IOSPhysicalPlatform{
			BuildDir: t.TempDir(),
			run: func(_ context.Context, name string, args ...string) ([]byte, error) {
				for _, a := range args {
					if a == "install" {
						installCount++
						return []byte("ok"), nil
					}
					if a == "test-without-building" {
						runCount++
						return []byte("ok"), nil
					}
				}
				return []byte("ok"), nil
			},
		}
		runner := tlsRunner(srv, nil, ios)
		_, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: "00000000-0000-0000-0000-00000000b006", Platform: "ios", DeviceID: "UDID-X",
			BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "UITests",
		})
		if err == nil || !strings.Contains(err.Error(), "expected boolean") {
			t.Fatalf("expected IsUITestBundle type error, got: %v", err)
		}
		if installCount != 0 {
			t.Fatalf("expected zero installs, got %d", installCount)
		}
		if runCount != 0 {
			t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
		}
	})

	t.Run("UITargetAppPath as integer", func(t *testing.T) {
		plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>UITests</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.example.Host</string>
		<key>ProductModuleName</key>
		<string>UITests</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/UITests.xctest</string>
		<key>TestHostPath</key>
		<string>__TESTROOT__/Runner.app</string>
		<key>UITargetAppPath</key>
		<integer>42</integer>
	</dict>
</dict>
</plist>`)
		zipContent := makeTestZip(t, map[string][]byte{
			"Runner.app/Info.plist":     []byte("<plist/>"),
			"Runner.app/Runner":         []byte("fake"),
			"UITests.xctest/Info.plist": []byte("<plist/>"),
			"UITests.xctest/Tests":      []byte("fake"),
			"App.xctestrun":             plist,
		})
		digest := digestOf(zipContent)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
		defer srv.Close()

		var installCount, runCount int
		ios := &IOSPhysicalPlatform{
			BuildDir: t.TempDir(),
			run: func(_ context.Context, name string, args ...string) ([]byte, error) {
				for _, a := range args {
					if a == "install" {
						installCount++
						return []byte("ok"), nil
					}
					if a == "test-without-building" {
						runCount++
						return []byte("ok"), nil
					}
				}
				return []byte("ok"), nil
			},
		}
		runner := tlsRunner(srv, nil, ios)
		_, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: "00000000-0000-0000-0000-00000000b007", Platform: "ios", DeviceID: "UDID-X",
			BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "UITests",
		})
		if err == nil || !strings.Contains(err.Error(), "expected string") {
			t.Fatalf("expected UITargetAppPath type error, got: %v", err)
		}
		if installCount != 0 {
			t.Fatalf("expected zero installs, got %d", installCount)
		}
		if runCount != 0 {
			t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
		}
	})
}

func TestIOSInvalidResolvedSelectorRejected(t *testing.T) {
	plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Bad Name!</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>com.example.App</string>
		<key>ProductModuleName</key>
		<string>BadName</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/BadName.xctest</string>
		<key>TestHostPath</key>
		<string>__TESTROOT__/App.app</string>
	</dict>
</dict>
</plist>`)
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":        []byte("<plist/>"),
		"App.app/App":               []byte("fake"),
		"BadName.xctest/Info.plist": []byte("<plist/>"),
		"BadName.xctest/Tests":      []byte("fake"),
		"App.xctestrun":             plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
	defer srv.Close()

	var installCount, runCount int
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
				if a == "test-without-building" {
					runCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000b003", Platform: "ios", DeviceID: "UDID-X",
		BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "com.example.App",
	})
	if err == nil {
		t.Fatal("expected resolved selector rejection")
	}
	if !strings.Contains(err.Error(), "invalid name for use as -only-testing selector") {
		t.Fatalf("expected resolved-selector error, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
	if runCount != 0 {
		t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
	}
}

func TestIOSSharedBlueprintNameAcrossConfigurationsRejected(t *testing.T) {
	plist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>TestConfigurations</key>
	<array>
		<dict>
			<key>Name</key>
			<string>Config1</string>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>BlueprintName</key>
					<string>UITests</string>
					<key>TestHostBundleIdentifier</key>
					<string>com.example.Host1</string>
					<key>TestBundlePath</key>
					<string>__TESTROOT__/UITests.xctest</string>
					<key>TestHostPath</key>
					<string>__TESTROOT__/App.app</string>
				</dict>
			</array>
		</dict>
		<dict>
			<key>Name</key>
			<string>Config2</string>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>BlueprintName</key>
					<string>UITests</string>
					<key>TestHostBundleIdentifier</key>
					<string>com.example.Host2</string>
					<key>TestBundlePath</key>
					<string>__TESTROOT__/UITests.xctest</string>
					<key>TestHostPath</key>
					<string>__TESTROOT__/App.app</string>
				</dict>
			</array>
		</dict>
	</array>
</dict>
</plist>`)
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":        []byte("<plist/>"),
		"App.app/App":               []byte("fake"),
		"UITests.xctest/Info.plist": []byte("<plist/>"),
		"UITests.xctest/Tests":      []byte("fake"),
		"App.xctestrun":             plist,
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(zipContent) }))
	defer srv.Close()

	var installCount, runCount int
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for _, a := range args {
				if a == "install" {
					installCount++
					return []byte("ok"), nil
				}
				if a == "test-without-building" {
					runCount++
					return []byte("ok"), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, nil, ios)
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-00000000b004", Platform: "ios", DeviceID: "UDID-X",
		BuildRef: "b", BuildDigest: digest, BuildURL: srv.URL + "/app.zip", TestPlan: "com.example.Host1",
	})
	if err == nil || !strings.Contains(err.Error(), "appears in") {
		t.Fatalf("expected shared BlueprintName rejection, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
	if runCount != 0 {
		t.Fatalf("expected zero xcodebuild runs, got %d", runCount)
	}
}

func TestIOSLaunchFailedOverridesPassingXCResult(t *testing.T) {
	callNum := 0
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			callNum++
			if callNum == 1 {
				return []byte("xcodebuild output"), fmt.Errorf("exit status 65")
			}
			return []byte(`{"result":"Passed","totalTestCount":5,"passedTests":5,"failedTests":0,"skippedTests":0,"title":"Test Summary","statistics":[],"testFailures":[]}`), nil
		},
	}
	paths := BuildPaths{TestPath: "/fake/test.xctestrun"}
	result, err := ios.RunTest(context.Background(), "UDID-123", "com.example.UITests", paths)
	if err != nil {
		t.Fatal(err)
	}
	if result.Passed {
		t.Fatal("launch failure must override passing xcresult")
	}
	if result.Summary != "xcodebuild exited with error despite passing xcresult" {
		t.Fatalf("summary = %q", result.Summary)
	}
}

func TestAndroidFakeToolSuccessFixture(t *testing.T) {
	fakeADB := filepath.Join(t.TempDir(), "adb")
	os.WriteFile(fakeADB, []byte(`#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    version)
      echo "Android Debug Bridge version 1.0.41"; exit 0 ;;
    install)
      echo "Success"; exit 0 ;;
    instrument)
      cat <<'RESULT'
INSTRUMENTATION_STATUS: class=com.example.LoginTest
INSTRUMENTATION_STATUS: current=1
INSTRUMENTATION_STATUS: numtests=3
INSTRUMENTATION_STATUS: test=testLogin
INSTRUMENTATION_STATUS_CODE: 0

Test results for InstrumentationTestRunner=...
Time: 1.234

OK (3 tests)


INSTRUMENTATION_CODE: -1
RESULT
      exit 0 ;;
  esac
done
`), 0o755)

	fakeAnalyzer := fakeApkAnalyzerScript(t, "com.example.app", "com.example.test", "com.example.app", "androidx.test.runner.AndroidJUnitRunner")
	buildDir := t.TempDir()
	digest := stageAndroidZip(t, buildDir, "build-00000000-0000-0000-0000-0000000000c0")

	android := &AndroidPlatform{ADBPath: fakeADB, ApkAnalyzerPath: fakeAnalyzer, BuildDir: buildDir}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-0000000000c0",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		TestPlan:    "com.example.test/androidx.test.runner.AndroidJUnitRunner",
	})
	if err != nil {
		t.Fatal(err)
	}

	status := waitForResult(t, runner, "00000000-0000-0000-0000-0000000000c0")
	if !status.Result.Passed {
		t.Fatalf("expected pass, got: %+v", status.Result)
	}
	if status.Result.Summary != "all 3 tests passed" {
		t.Fatalf("summary = %q", status.Result.Summary)
	}
}

func TestAndroidFakeToolFailureFixture(t *testing.T) {
	fakeADB := filepath.Join(t.TempDir(), "adb")
	os.WriteFile(fakeADB, []byte(`#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    version)
      echo "Android Debug Bridge version 1.0.41"; exit 0 ;;
    install)
      echo "Success"; exit 0 ;;
    instrument)
      cat <<'RESULT'
Tests run: 5, Failures: 2

FAILURES!!!

INSTRUMENTATION_CODE: -1
RESULT
      exit 0 ;;
  esac
done
`), 0o755)

	fakeAnalyzer := fakeApkAnalyzerScript(t, "com.example.app", "com.example.test", "com.example.app", "androidx.test.runner.AndroidJUnitRunner")
	buildDir := t.TempDir()
	digest := stageAndroidZip(t, buildDir, "build-00000000-0000-0000-0000-0000000000c1")

	android := &AndroidPlatform{ADBPath: fakeADB, ApkAnalyzerPath: fakeAnalyzer, BuildDir: buildDir}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   "00000000-0000-0000-0000-0000000000c1",
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		TestPlan:    "com.example.test/androidx.test.runner.AndroidJUnitRunner",
	})
	if err != nil {
		t.Fatal(err)
	}

	status := waitForResult(t, runner, "00000000-0000-0000-0000-0000000000c1")
	if status.Result.Passed {
		t.Fatal("expected failure")
	}
	if status.Result.Summary != "5 tests, 2 failed" {
		t.Fatalf("summary = %q", status.Result.Summary)
	}
}

func TestAndroidFakeToolMissingBuildFixture(t *testing.T) {
	fakeADB := filepath.Join(t.TempDir(), "adb")
	os.WriteFile(fakeADB, []byte("#!/bin/sh\necho 'Android Debug Bridge version 1.0.41'\n"), 0o755)

	buildDir := t.TempDir()
	android := &AndroidPlatform{ADBPath: fakeADB, BuildDir: buildDir}
	runner := NewRunner(android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: "00000000-0000-0000-0000-0000000000c2",
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "missing-build",
		TestPlan:  "com.example.test/runner",
	})
	if err == nil {
		t.Fatal("expected error for missing build")
	}
	if !strings.Contains(err.Error(), "no verified archive") {
		t.Fatalf("error = %q, want 'no verified archive'", err.Error())
	}
}

func TestAndroidFakeToolCancelledFixture(t *testing.T) {
	bp := &blockingPlatform{
		installStarted: make(chan struct{}),
		ctxDone:        make(chan struct{}),
	}
	runner := NewRunner(bp, nil)

	reqID := "00000000-0000-0000-0000-0000000000c3"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.example.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	<-bp.installStarted
	runner.CancelTest(reqID)
	<-bp.ctxDone

	status := waitForResult(t, runner, reqID)
	if !status.Cancelled {
		t.Fatal("expected cancelled")
	}
	if status.Result.Passed {
		t.Fatal("cancelled must not pass")
	}
}

func TestAndroidFakeToolExpiryFixture(t *testing.T) {
	bp := &blockingPlatform{
		installStarted: make(chan struct{}),
		ctxDone:        make(chan struct{}),
	}
	runner := NewRunner(bp, nil)

	reqID := "00000000-0000-0000-0000-0000000000c4"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID: reqID,
		Platform:  "android",
		DeviceID:  "serial-X",
		BuildRef:  "build-1",
		TestPlan:  "com.example.test/runner",
		ExpiresAt: time.Now().Add(100 * time.Millisecond),
	})
	if err != nil {
		t.Fatal(err)
	}

	<-bp.installStarted
	<-bp.ctxDone

	status := waitForResult(t, runner, reqID)
	if !status.Cancelled {
		t.Fatal("expected cancelled on expiry")
	}
	if status.Result.Passed {
		t.Fatal("expired must not pass")
	}
}

func TestValidateBuildURLParseErrorRedacted(t *testing.T) {
	_, err := validateBuildURL("://bad?secret=SENTINEL_VALUE", "artifacts.example.com")
	if err == nil {
		t.Fatal("expected error from invalid URL")
	}
	if strings.Contains(err.Error(), "SENTINEL_VALUE") {
		t.Fatalf("query param leaked in parse error: %s", err.Error())
	}
	if err.Error() != "invalid build URL" {
		t.Fatalf("expected fixed error message, got: %s", err.Error())
	}
}

func stageExtractedIOS(t *testing.T, buildDir, localName string) {
	t.Helper()
	extractDir := filepath.Join(buildDir, localName)
	appDir := filepath.Join(extractDir, "App.app")
	os.MkdirAll(appDir, 0o755)
	os.WriteFile(filepath.Join(appDir, "Info.plist"), []byte("<plist/>"), 0o644)
	os.WriteFile(filepath.Join(appDir, "App"), []byte("fake-binary"), 0o644)
	testDir := filepath.Join(extractDir, "com.example.UITests.xctest")
	os.MkdirAll(testDir, 0o755)
	os.WriteFile(filepath.Join(testDir, "Info.plist"), []byte("<plist/>"), 0o644)
	os.WriteFile(filepath.Join(extractDir, "App.xctestrun"), fakeXCTestRunPlist("App", "com.example.UITests", "com.example.App"), 0o644)
	os.WriteFile(filepath.Join(buildDir, localName+".zip"), []byte("fake-zip"), 0o644)
}

func fakeXCTestRunPlist(appName, targetName, bundleID string) []byte {
	return []byte(fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>%s</key>
	<dict>
		<key>TestHostBundleIdentifier</key>
		<string>%s</string>
		<key>ProductModuleName</key>
		<string>%s</string>
		<key>TestBundlePath</key>
		<string>__TESTROOT__/%s.xctest</string>
		<key>TestHostPath</key>
		<string>__TESTROOT__/%s.app</string>
	</dict>
</dict>
</plist>`, targetName, bundleID, targetName, targetName, appName))
}

func fakeUITestXCTestRunFormat2(runnerAppName, targetAppName, targetName, bundleID string) []byte {
	return []byte(fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>TestConfigurations</key>
	<array>
		<dict>
			<key>Name</key>
			<string>Test Scheme Action</string>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>BlueprintName</key>
					<string>%s</string>
					<key>TestHostBundleIdentifier</key>
					<string>%s</string>
					<key>ProductModuleName</key>
					<string>%s</string>
					<key>TestBundlePath</key>
					<string>__TESTHOST__/PlugIns/%s.xctest</string>
					<key>TestHostPath</key>
					<string>__TESTROOT__/%s.app</string>
					<key>UITargetAppPath</key>
					<string>__TESTROOT__/%s.app</string>
				</dict>
			</array>
		</dict>
	</array>
	<key>__xctestrun_metadata__</key>
	<dict>
		<key>FormatVersion</key>
		<integer>2</integer>
	</dict>
</dict>
</plist>`, targetName, bundleID, targetName, targetName, runnerAppName, targetAppName))
}

func stageIOSZip(t *testing.T, buildDir, localName string) string {
	t.Helper()
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":                    []byte("<plist/>"),
		"App.app/App":                           []byte("fake-binary"),
		"com.example.UITests.xctest/Info.plist": []byte("<plist/>"),
		"com.example.UITests.xctest/UITests":    []byte("fake-test-binary"),
		"App.xctestrun":                         fakeXCTestRunPlist("App", "com.example.UITests", "com.example.App"),
	})
	os.MkdirAll(buildDir, 0o755)
	os.WriteFile(filepath.Join(buildDir, localName+".zip"), zipContent, 0o644)
	return digestOf(zipContent)
}

func TestInterleavedIOSRequestsNoRace(t *testing.T) {
	gate := make(chan struct{})
	buildDir := t.TempDir()
	digest1 := stageIOSZip(t, buildDir, "build-00000000-0000-0000-0000-0000000000d0")
	digest2 := stageIOSZip(t, buildDir, "build-00000000-0000-0000-0000-0000000000d1")
	ios := &IOSPhysicalPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			switch {
			case name == "xcodebuild":
				<-gate
				return []byte("xcodebuild output"), nil
			case name == "xcrun" && len(args) > 0 && args[0] == "xcresulttool":
				return []byte(`{"result":"Passed","totalTestCount":2,"passedTests":2,"failedTests":0,"skippedTests":0,"title":"Test Summary","statistics":[],"testFailures":[]}`), nil
			default:
				return []byte("ok"), nil
			}
		},
	}
	runner := NewRunner(nil, ios)

	req1 := StartRequest{
		RequestID: "00000000-0000-0000-0000-0000000000d0",
		Platform:  "ios", DeviceID: "UDID-1", BuildRef: "build-1", BuildDigest: digest1, TestPlan: "com.example.UITests",
	}
	req2 := StartRequest{
		RequestID: "00000000-0000-0000-0000-0000000000d1",
		Platform:  "ios", DeviceID: "UDID-2", BuildRef: "build-2", BuildDigest: digest2, TestPlan: "com.example.UITests",
	}

	_, err1 := runner.StartTest(context.Background(), req1)
	if err1 != nil {
		t.Fatal(err1)
	}
	_, err2 := runner.StartTest(context.Background(), req2)
	if err2 != nil {
		t.Fatal(err2)
	}

	close(gate)

	s1 := waitForResult(t, runner, req1.RequestID)
	s2 := waitForResult(t, runner, req2.RequestID)
	if !s1.Result.Passed {
		t.Fatalf("request 1 should pass: %+v", s1.Result)
	}
	if !s2.Result.Passed {
		t.Fatalf("request 2 should pass: %+v", s2.Result)
	}
}

func TestCleanDirectoryAndroidProvisioningFixture(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("clean-android-app"),
		"test.apk": []byte("clean-android-test"),
	})
	digest := digestOf(zipContent)

	fakeADB := filepath.Join(t.TempDir(), "adb")
	os.WriteFile(fakeADB, []byte(`#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    version)
      echo "Android Debug Bridge version 1.0.41"; exit 0 ;;
    install)
      echo "Success"; exit 0 ;;
    instrument)
      cat <<'RESULT'
Test results for InstrumentationTestRunner=...
Time: 1.0

OK (2 tests)

INSTRUMENTATION_CODE: -1
RESULT
      exit 0 ;;
  esac
done
`), 0o755)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	fakeAnalyzer := fakeApkAnalyzerScript(t, "com.example.app", "com.example.test", "com.example.app", "runner")
	buildDir := t.TempDir()
	android := &AndroidPlatform{ADBPath: fakeADB, ApkAnalyzerPath: fakeAnalyzer, BuildDir: buildDir}
	runner := tlsRunner(srv, android, nil)

	entries, _ := os.ReadDir(buildDir)
	if len(entries) != 0 {
		t.Fatalf("build directory not empty at start: %v", entries)
	}

	reqID := "00000000-0000-0000-0000-0000000000e0"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "clean-build",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/clean-build.zip",
		TestPlan:    "com.example.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}

	status := waitForResult(t, runner, reqID)
	if !status.Result.Passed {
		t.Fatalf("expected pass from clean directory, got: %+v", status.Result)
	}
	if status.Result.Summary != "all 2 tests passed" {
		t.Fatalf("summary = %q", status.Result.Summary)
	}

	localName := "build-" + reqID
	appAPK := filepath.Join(buildDir, localName, "app.apk")
	if _, err := os.Stat(appAPK); err != nil {
		t.Fatalf("app APK not found after provisioning: %v", err)
	}
	testAPK := filepath.Join(buildDir, localName, "test.apk")
	if _, err := os.Stat(testAPK); err != nil {
		t.Fatalf("test APK not found after provisioning: %v", err)
	}
}

func TestCleanDirectoryIOSProvisioningFixture(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":                    []byte("<plist/>"),
		"App.app/App":                           []byte("clean-ios-binary"),
		"com.example.UITests.xctest/Info.plist": []byte("<plist/>"),
		"com.example.UITests.xctest/UITests":    []byte("fake-test-binary"),
		"App.xctestrun":                         fakeXCTestRunPlist("App", "com.example.UITests", "com.example.App"),
	})
	digest := digestOf(zipContent)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	fakeDevicectl := filepath.Join(t.TempDir(), "xcrun")
	os.WriteFile(fakeDevicectl, []byte("#!/bin/sh\necho 'ok'\n"), 0o755)
	fakeXcodebuild := filepath.Join(t.TempDir(), "xcodebuild")
	os.WriteFile(fakeXcodebuild, []byte("#!/bin/sh\necho 'xcodebuild output'\n"), 0o755)

	ios := &IOSPhysicalPlatform{
		BuildDir:      buildDir,
		DevicectlPath: fakeDevicectl,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			switch {
			case name == "xcrun" && len(args) > 0 && args[0] == "xcresulttool":
				return []byte(`{"result":"Passed","totalTestCount":3,"passedTests":3,"failedTests":0,"skippedTests":0,"title":"Test Summary","statistics":[],"testFailures":[]}`), nil
			case strings.Contains(name, "xcrun") || strings.Contains(name, "devicectl"):
				return []byte("ok"), nil
			case name == "xcodebuild":
				return []byte("xcodebuild output"), nil
			}
			return nil, fmt.Errorf("unexpected: %s", name)
		},
	}
	runner := tlsRunner(srv, nil, ios)

	entries, _ := os.ReadDir(buildDir)
	if len(entries) != 0 {
		t.Fatalf("build directory not empty at start: %v", entries)
	}

	reqID := "00000000-0000-0000-0000-0000000000e1"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "ios",
		DeviceID:    "UDID-123",
		BuildRef:    "clean-ios",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/clean-ios.zip",
		TestPlan:    "com.example.UITests",
	})
	if err != nil {
		t.Fatal(err)
	}

	status := waitForResult(t, runner, reqID)
	if !status.Result.Passed {
		t.Fatalf("expected pass from clean directory, got: %+v", status.Result)
	}
	if status.Result.Summary != "all 3 tests passed" {
		t.Fatalf("summary = %q", status.Result.Summary)
	}

	localName := "build-" + reqID
	appDir := filepath.Join(buildDir, localName, "App.app")
	info, err := os.Stat(appDir)
	if err != nil {
		t.Fatalf(".app not found after provisioning: %v", err)
	}
	if !info.IsDir() {
		t.Fatal(".app should be a directory bundle")
	}
	plist := filepath.Join(appDir, "Info.plist")
	if _, err := os.Stat(plist); err != nil {
		t.Fatalf("Info.plist not found inside .app bundle: %v", err)
	}
	xctestrun := filepath.Join(buildDir, localName, "App.xctestrun")
	if _, err := os.Stat(xctestrun); err != nil {
		t.Fatalf(".xctestrun not found after provisioning: %v", err)
	}
}

func TestZipPathTraversalRejected(t *testing.T) {
	for _, name := range []string{
		"../../../etc/evil.apk",
		"../evil.apk",
		"../../passwd",
	} {
		var buf bytes.Buffer
		w := zip.NewWriter(&buf)
		f, _ := w.Create(name)
		f.Write([]byte("evil"))
		w.Close()

		dir := t.TempDir()
		archive := filepath.Join(dir, "evil.zip")
		os.WriteFile(archive, buf.Bytes(), 0o644)

		extractDir := filepath.Join(dir, "extracted")
		err := extractZip(archive, extractDir, "android")
		if err == nil {
			t.Fatalf("extractZip should reject path %q", name)
		}
		if !strings.Contains(err.Error(), "unsafe path") && !strings.Contains(err.Error(), "escapes") {
			t.Fatalf("unexpected error for %q: %v", name, err)
		}
	}
}

func TestZipNonArtifactFilesSkipped(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":    []byte("real-app"),
		"test.apk":   []byte("real-test"),
		"README.txt": []byte("should be skipped"),
		"malware.sh": []byte("should be skipped"),
	})

	dir := t.TempDir()
	archive := filepath.Join(dir, "test.zip")
	os.WriteFile(archive, zipContent, 0o644)

	extractDir := filepath.Join(dir, "extracted")
	err := extractZip(archive, extractDir, "android")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(extractDir, "README.txt")); err == nil {
		t.Fatal("non-APK files should be skipped")
	}
	if _, err := os.Stat(filepath.Join(extractDir, "malware.sh")); err == nil {
		t.Fatal("non-APK files should be skipped")
	}
	if _, err := os.Stat(filepath.Join(extractDir, "app.apk")); err != nil {
		t.Fatal("app.apk should be extracted")
	}
	if _, err := os.Stat(filepath.Join(extractDir, "test.apk")); err != nil {
		t.Fatal("test.apk should be extracted")
	}
}

func TestZipIOSBundlePreservesNestedPaths(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"App.app/Info.plist":                   []byte("<plist/>"),
		"App.app/App":                          []byte("binary"),
		"App.app/Frameworks/Lib.framework/Lib": []byte("dylib"),
		"App.xctestrun":                        []byte("xctestrun"),
		"README.txt":                           []byte("skipped"),
	})

	dir := t.TempDir()
	archive := filepath.Join(dir, "test.zip")
	os.WriteFile(archive, zipContent, 0o644)

	extractDir := filepath.Join(dir, "extracted")
	err := extractZip(archive, extractDir, "ios")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		filepath.Join(extractDir, "App.app", "Info.plist"),
		filepath.Join(extractDir, "App.app", "App"),
		filepath.Join(extractDir, "App.app", "Frameworks", "Lib.framework", "Lib"),
		filepath.Join(extractDir, "App.xctestrun"),
	} {
		if _, err := os.Stat(want); err != nil {
			t.Fatalf("expected %s to be extracted: %v", want, err)
		}
	}
	if _, err := os.Stat(filepath.Join(extractDir, "README.txt")); err == nil {
		t.Fatal("non-artifact file should be skipped")
	}
}

func makeTestZipWithMode(t *testing.T, files map[string]struct {
	content []byte
	mode    os.FileMode
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, entry := range files {
		header := &zip.FileHeader{Name: name, Method: zip.Deflate}
		header.SetMode(entry.mode)
		f, err := w.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		f.Write(entry.content)
	}
	w.Close()
	return buf.Bytes()
}

func TestExtractZipPreservesExecutablePermissions(t *testing.T) {
	zipData := makeTestZipWithMode(t, map[string]struct {
		content []byte
		mode    os.FileMode
	}{
		"App.app/App":        {[]byte("binary"), 0o755},
		"App.app/Info.plist": {[]byte("<plist/>"), 0o644},
		"App.xctestrun":      {[]byte("xctestrun"), 0o644},
	})

	dir := t.TempDir()
	archive := filepath.Join(dir, "test.zip")
	os.WriteFile(archive, zipData, 0o644)

	extractDir := filepath.Join(dir, "extracted")
	if err := extractZip(archive, extractDir, "ios"); err != nil {
		t.Fatal(err)
	}

	binary := filepath.Join(extractDir, "App.app", "App")
	info, err := os.Stat(binary)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("executable permission lost: mode %o", info.Mode().Perm())
	}

	plist := filepath.Join(extractDir, "App.app", "Info.plist")
	info, err = os.Stat(plist)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0o111 != 0 {
		t.Fatalf("non-executable file gained execute permission: mode %o", info.Mode().Perm())
	}
}

func TestIOSDevicectlDefaultCommandFixture(t *testing.T) {
	var commands []string
	xcresultData := xcResultJSON("Passed", 5, 5, 0, 0)
	ios := &IOSPhysicalPlatform{
		BuildDir: t.TempDir(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			cmd := name + " " + strings.Join(args, " ")
			commands = append(commands, cmd)
			switch {
			case name == "xcrun" && len(args) > 1 && args[0] == "devicectl" && args[1] == "list":
				return []byte("-- Available Devices --\nUDID-TEST  iPhone 15 Pro"), nil
			case name == "xcrun" && len(args) > 2 && args[0] == "devicectl" && args[1] == "device" && args[2] == "install":
				return []byte("Install succeeded"), nil
			case name == "xcodebuild":
				return []byte("xcodebuild output"), nil
			case name == "xcrun" && len(args) > 1 && args[0] == "xcresulttool":
				return []byte(xcresultData), nil
			}
			return nil, fmt.Errorf("unexpected: %s %v", name, args)
		},
	}

	if err := ios.Available(context.Background()); err != nil {
		t.Fatalf("Available failed: %v", err)
	}
	if len(commands) != 1 || !strings.Contains(commands[0], "xcrun devicectl list devices") {
		t.Fatalf("Available should call xcrun devicectl list devices, got: %v", commands)
	}

	stageExtractedIOS(t, ios.BuildDir, "build-test")
	paths, err := ios.VerifyBuild(context.Background(), "build-test")
	if err != nil {
		t.Fatal(err)
	}
	if paths.AppPath != "" {
		t.Fatalf("AppPath should be empty after VerifyBuild, got %q", paths.AppPath)
	}
	if !strings.HasSuffix(paths.TestPath, ".xctestrun") {
		t.Fatalf("paths = %+v", paths)
	}
	verified, err := ios.verifyXCTestRunPackage(paths, "com.example.UITests")
	if err != nil {
		t.Fatalf("verifyXCTestRunPackage: %v", err)
	}
	if len(verified.AppPaths) == 0 {
		t.Fatal("expected at least one install path")
	}

	commands = nil
	for _, app := range verified.AppPaths {
		installPaths := paths
		installPaths.AppPath = app
		if err := ios.Install(context.Background(), "UDID-TEST", installPaths); err != nil {
			t.Fatal(err)
		}
	}
	if len(commands) != 1 || !strings.Contains(commands[0], "xcrun devicectl device install app --device UDID-TEST") {
		t.Fatalf("Install command = %v", commands)
	}

	commands = nil
	result, err := ios.RunTest(context.Background(), "UDID-TEST", verified.Name, paths)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Passed || result.Summary != "all 5 tests passed" {
		t.Fatalf("result = %+v", result)
	}
	if len(commands) < 2 {
		t.Fatalf("RunTest should call xcodebuild + xcresulttool, got: %v", commands)
	}
	if !strings.Contains(commands[0], "xcodebuild test-without-building") {
		t.Fatalf("first command should be xcodebuild, got: %s", commands[0])
	}
	if !strings.Contains(commands[0], "-only-testing:com.example.UITests") {
		t.Fatalf("xcodebuild should include -only-testing, got: %s", commands[0])
	}
	if !strings.Contains(commands[1], "xcrun xcresulttool get test-results summary") {
		t.Fatalf("second command should be xcrun xcresulttool, got: %s", commands[1])
	}
}

func TestAndroidVerifyBuildRequiresMatchingPair(t *testing.T) {
	buildDir := t.TempDir()
	localName := "build-pair-test"

	t.Run("app only no instrumentation", func(t *testing.T) {
		extractDir := filepath.Join(buildDir, localName+"-app")
		os.MkdirAll(extractDir, 0o755)
		os.WriteFile(filepath.Join(extractDir, "app.apk"), []byte("app"), 0o644)
		android := &AndroidPlatform{BuildDir: buildDir}
		_, err := android.VerifyBuild(context.Background(), localName+"-app")
		if err == nil || !strings.Contains(err.Error(), "no instrumentation test APK") {
			t.Fatalf("expected instrumentation test APK error, got: %v", err)
		}
	})

	t.Run("test only no app", func(t *testing.T) {
		extractDir := filepath.Join(buildDir, localName+"-test")
		os.MkdirAll(extractDir, 0o755)
		os.WriteFile(filepath.Join(extractDir, "test.apk"), []byte("test"), 0o644)
		android := &AndroidPlatform{BuildDir: buildDir}
		_, err := android.VerifyBuild(context.Background(), localName+"-test")
		if err == nil || !strings.Contains(err.Error(), "no app APK") {
			t.Fatalf("expected app APK error, got: %v", err)
		}
	})

	t.Run("two app APKs no test keyword", func(t *testing.T) {
		extractDir := filepath.Join(buildDir, localName+"-notest")
		os.MkdirAll(extractDir, 0o755)
		os.WriteFile(filepath.Join(extractDir, "app-release.apk"), []byte("app"), 0o644)
		os.WriteFile(filepath.Join(extractDir, "app-debug.apk"), []byte("debug"), 0o644)
		android := &AndroidPlatform{BuildDir: buildDir}
		_, err := android.VerifyBuild(context.Background(), localName+"-notest")
		if err == nil || !strings.Contains(err.Error(), "ambiguous") {
			t.Fatalf("two app APKs should be ambiguous: %v", err)
		}
	})

	t.Run("two test APKs ambiguous", func(t *testing.T) {
		extractDir := filepath.Join(buildDir, localName+"-2test")
		os.MkdirAll(extractDir, 0o755)
		os.WriteFile(filepath.Join(extractDir, "app.apk"), []byte("app"), 0o644)
		os.WriteFile(filepath.Join(extractDir, "unit-test.apk"), []byte("test1"), 0o644)
		os.WriteFile(filepath.Join(extractDir, "integration-test.apk"), []byte("test2"), 0o644)
		android := &AndroidPlatform{BuildDir: buildDir}
		_, err := android.VerifyBuild(context.Background(), localName+"-2test")
		if err == nil || !strings.Contains(err.Error(), "ambiguous") {
			t.Fatalf("two test APKs should be ambiguous: %v", err)
		}
	})

	t.Run("matched pair", func(t *testing.T) {
		extractDir := filepath.Join(buildDir, localName+"-pair")
		os.MkdirAll(extractDir, 0o755)
		os.WriteFile(filepath.Join(extractDir, "app-release.apk"), []byte("app"), 0o644)
		os.WriteFile(filepath.Join(extractDir, "app-androidTest.apk"), []byte("test"), 0o644)
		os.WriteFile(filepath.Join(buildDir, localName+"-pair.zip"), []byte("zip"), 0o644)
		android := &AndroidPlatform{BuildDir: buildDir}
		paths, err := android.VerifyBuild(context.Background(), localName+"-pair")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(paths.AppPath, "app-release.apk") {
			t.Fatalf("AppPath = %q, want app-release.apk", paths.AppPath)
		}
		if !strings.HasSuffix(paths.TestPath, "app-androidTest.apk") {
			t.Fatalf("TestPath = %q, want app-androidTest.apk", paths.TestPath)
		}
	})
}

func TestCachedExtractionMatchesPinnedArchive(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("pinned-app"),
		"test.apk": []byte("pinned-test"),
	})
	digest := digestOf(zipContent)

	buildDir := t.TempDir()
	localName := "build-00000000-0000-0000-0000-0000000000f0"
	archivePath := filepath.Join(buildDir, localName+".zip")
	os.WriteFile(archivePath, zipContent, 0o644)

	extractDir := filepath.Join(buildDir, localName)
	if err := extractZip(archivePath, extractDir, "android"); err != nil {
		t.Fatal(err)
	}

	if err := verifyDigest(archivePath, digest); err != nil {
		t.Fatalf("cached archive digest mismatch: %v", err)
	}

	android := &AndroidPlatform{BuildDir: buildDir}
	paths, err := android.VerifyBuild(context.Background(), localName)
	if err != nil {
		t.Fatal(err)
	}
	if paths.ArchivePath != archivePath {
		t.Fatalf("ArchivePath = %q, want %q", paths.ArchivePath, archivePath)
	}

	appContent, _ := os.ReadFile(paths.AppPath)
	if string(appContent) != "pinned-app" {
		t.Fatalf("extracted app content = %q, want pinned-app", string(appContent))
	}

	wrongDigest := "sha256:0000000000000000000000000000000000000000000000000000000000000000"
	if err := verifyDigest(archivePath, wrongDigest); err == nil {
		t.Fatal("wrong digest should fail verification")
	}
}

func fakeManifestRun(appPkg, testPkg, targetPkg, runner string) func(context.Context, string, ...string) ([]byte, error) {
	return func(_ context.Context, name string, args ...string) ([]byte, error) {
		for i, a := range args {
			if a == "install" && i+3 < len(args) {
				return []byte("Success"), nil
			}
			if a == "version" {
				return []byte("Android Debug Bridge version 1.0.41"), nil
			}
			if a == "instrument" {
				return []byte("OK (1 test)\n\nINSTRUMENTATION_CODE: -1"), nil
			}
			if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
				apkPath := filepath.Base(args[i+2])
				if strings.Contains(apkPath, "test") {
					return []byte(testManifestXML(testPkg, targetPkg, runner)), nil
				}
				return []byte(appManifestXML(appPkg)), nil
			}
		}
		return []byte("ok"), nil
	}
}

func TestStartTestInstallsPinnedArchiveContent(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("pinned-app-bytes"),
		"test.apk": []byte("pinned-test-bytes"),
	})
	digest := digestOf(zipContent)

	var installedPaths []string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	android := &AndroidPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for i, a := range args {
				if a == "install" && i+3 < len(args) {
					installedPaths = append(installedPaths, args[i+3])
					return []byte("Success"), nil
				}
				if a == "version" {
					return []byte("Android Debug Bridge version 1.0.41"), nil
				}
				if a == "instrument" {
					return []byte("OK (1 test)\n\nINSTRUMENTATION_CODE: -1"), nil
				}
				if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
					apkPath := filepath.Base(args[i+2])
					if strings.Contains(apkPath, "test") {
						return []byte(testManifestXML("com.test", "com.app", "runner")), nil
					}
					return []byte(appManifestXML("com.app")), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, android, nil)

	reqID := "00000000-0000-0000-0000-0000000000f1"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForResult(t, runner, reqID)

	if len(installedPaths) < 2 {
		t.Fatalf("expected 2 install calls (app + test), got %d", len(installedPaths))
	}
	appContent, err := os.ReadFile(installedPaths[0])
	if err != nil {
		t.Fatal(err)
	}
	if string(appContent) != "pinned-app-bytes" {
		t.Fatalf("installed app content = %q, want pinned-app-bytes", string(appContent))
	}
	testContent, err := os.ReadFile(installedPaths[1])
	if err != nil {
		t.Fatal(err)
	}
	if string(testContent) != "pinned-test-bytes" {
		t.Fatalf("installed test content = %q, want pinned-test-bytes", string(testContent))
	}

	archivePath := filepath.Join(buildDir, "build-"+reqID+".zip")
	if err := verifyDigest(archivePath, digest); err != nil {
		t.Fatalf("archive digest should still match after install: %v", err)
	}
}

func TestStartTestReExtractsFromCachedZIP(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("pinned-app-bytes"),
		"test.apk": []byte("pinned-test-bytes"),
	})
	digest := digestOf(zipContent)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	buildDir := t.TempDir()
	reqID := "00000000-0000-0000-0000-0000000000f2"
	localName := "build-" + reqID
	os.WriteFile(filepath.Join(buildDir, localName+".zip"), zipContent, 0o644)
	extractDir := filepath.Join(buildDir, localName)
	os.MkdirAll(extractDir, 0o755)
	os.WriteFile(filepath.Join(extractDir, "app.apk"), []byte("tampered-app"), 0o644)
	os.WriteFile(filepath.Join(extractDir, "test.apk"), []byte("tampered-test"), 0o644)

	var installedPaths []string
	android := &AndroidPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for i, a := range args {
				if a == "install" && i+3 < len(args) {
					installedPaths = append(installedPaths, args[i+3])
					return []byte("Success"), nil
				}
				if a == "version" {
					return []byte("Android Debug Bridge version 1.0.41"), nil
				}
				if a == "instrument" {
					return []byte("OK (1 test)\n\nINSTRUMENTATION_CODE: -1"), nil
				}
				if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
					apkPath := filepath.Base(args[i+2])
					if strings.Contains(apkPath, "test") {
						return []byte(testManifestXML("com.test", "com.app", "runner")), nil
					}
					return []byte(appManifestXML("com.app")), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, android, nil)

	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "com.test/runner",
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForResult(t, runner, reqID)

	if len(installedPaths) < 2 {
		t.Fatalf("expected 2 install calls, got %d", len(installedPaths))
	}
	appContent, _ := os.ReadFile(installedPaths[0])
	if string(appContent) != "pinned-app-bytes" {
		t.Fatalf("installed app = %q, want pinned-app-bytes (tampered content should not survive)", string(appContent))
	}
	testContent, _ := os.ReadFile(installedPaths[1])
	if string(testContent) != "pinned-test-bytes" {
		t.Fatalf("installed test = %q, want pinned-test-bytes (tampered content should not survive)", string(testContent))
	}
}

func TestAPKMetadataMismatchBlocksInstallAndRun(t *testing.T) {
	cases := []struct {
		name     string
		appPkg   string
		testPkg  string
		target   string
		runner   string
		testPlan string
		wantErr  string
	}{
		{
			name:     "instrumentation targets wrong app",
			appPkg:   "com.example.app",
			testPkg:  "com.example.test",
			target:   "com.other.app",
			runner:   "androidx.test.runner.AndroidJUnitRunner",
			testPlan: "com.example.test/androidx.test.runner.AndroidJUnitRunner",
			wantErr:  "targets",
		},
		{
			name:     "testPlan package mismatches test APK",
			appPkg:   "com.example.app",
			testPkg:  "com.example.test",
			target:   "com.example.app",
			runner:   "androidx.test.runner.AndroidJUnitRunner",
			testPlan: "com.wrong.test/androidx.test.runner.AndroidJUnitRunner",
			wantErr:  "does not match test APK package",
		},
		{
			name:     "testPlan runner mismatches test APK",
			appPkg:   "com.example.app",
			testPkg:  "com.example.test",
			target:   "com.example.app",
			runner:   "androidx.test.runner.AndroidJUnitRunner",
			testPlan: "com.example.test/com.wrong.Runner",
			wantErr:  "does not match test APK runner",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			zipContent := makeTestZip(t, map[string][]byte{
				"app.apk":  []byte("app-bytes"),
				"test.apk": []byte("test-bytes"),
			})
			digest := digestOf(zipContent)
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Write(zipContent)
			}))
			defer srv.Close()

			var installCount int
			var runCount int
			buildDir := t.TempDir()
			android := &AndroidPlatform{
				BuildDir: buildDir,
				run: func(_ context.Context, name string, args ...string) ([]byte, error) {
					for i, a := range args {
						if a == "install" {
							installCount++
							return []byte("Success"), nil
						}
						if a == "version" {
							return []byte("Android Debug Bridge version 1.0.41"), nil
						}
						if a == "instrument" {
							runCount++
							return []byte("OK (1 test)"), nil
						}
						if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
							apkPath := filepath.Base(args[i+2])
							if strings.Contains(apkPath, "test") {
								return []byte(testManifestXML(tc.testPkg, tc.target, tc.runner)), nil
							}
							return []byte(appManifestXML(tc.appPkg)), nil
						}
					}
					return []byte("ok"), nil
				},
			}
			runner := tlsRunner(srv, android, nil)

			reqID := "00000000-0000-0000-0000-0000000000a1"
			_, err := runner.StartTest(context.Background(), StartRequest{
				RequestID:   reqID,
				Platform:    "android",
				DeviceID:    "serial-X",
				BuildRef:    "build-1",
				BuildDigest: digest,
				BuildURL:    srv.URL + "/builds/app.zip",
				TestPlan:    tc.testPlan,
			})
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("expected error containing %q, got: %v", tc.wantErr, err)
			}
			if installCount != 0 {
				t.Fatalf("expected zero installs, got %d", installCount)
			}
			if runCount != 0 {
				t.Fatalf("expected zero test runs, got %d", runCount)
			}
		})
	}
}

func TestAPKMetadataNoInstrumentationBlocksRun(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("app-bytes"),
		"test.apk": []byte("test-bytes"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	var installCount int
	buildDir := t.TempDir()
	android := &AndroidPlatform{
		BuildDir: buildDir,
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			for i, a := range args {
				if a == "install" {
					installCount++
					return []byte("Success"), nil
				}
				if a == "version" {
					return []byte("Android Debug Bridge version 1.0.41"), nil
				}
				if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
					apkPath := filepath.Base(args[i+2])
					if strings.Contains(apkPath, "test") {
						return []byte(appManifestXML("com.test")), nil
					}
					return []byte(appManifestXML("com.app")), nil
				}
			}
			return []byte("ok"), nil
		},
	}
	runner := tlsRunner(srv, android, nil)

	reqID := "00000000-0000-0000-0000-0000000000a2"
	_, err := runner.StartTest(context.Background(), StartRequest{
		RequestID:   reqID,
		Platform:    "android",
		DeviceID:    "serial-X",
		BuildRef:    "build-1",
		BuildDigest: digest,
		BuildURL:    srv.URL + "/builds/app.zip",
		TestPlan:    "com.test/runner",
	})
	if err == nil || !strings.Contains(err.Error(), "no instrumentation target") {
		t.Fatalf("expected error about no instrumentation target, got: %v", err)
	}
	if installCount != 0 {
		t.Fatalf("expected zero installs, got %d", installCount)
	}
}

func TestAPKRelativeRunnerNormalization(t *testing.T) {
	zipContent := makeTestZip(t, map[string][]byte{
		"app.apk":  []byte("app-bytes"),
		"test.apk": []byte("test-bytes"),
	})
	digest := digestOf(zipContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer srv.Close()

	t.Run("relative manifest runner matches expanded plan runner", func(t *testing.T) {
		var installCount int
		buildDir := t.TempDir()
		android := &AndroidPlatform{
			BuildDir: buildDir,
			run: func(_ context.Context, name string, args ...string) ([]byte, error) {
				for i, a := range args {
					if a == "install" {
						installCount++
						return []byte("Success"), nil
					}
					if a == "version" {
						return []byte("Android Debug Bridge version 1.0.41"), nil
					}
					if a == "instrument" {
						return []byte("OK (1 test)\n\nINSTRUMENTATION_CODE: -1"), nil
					}
					if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
						apkPath := filepath.Base(args[i+2])
						if strings.Contains(apkPath, "test") {
							return []byte(testManifestXML("com.test", "com.app", ".AndroidJUnitRunner")), nil
						}
						return []byte(appManifestXML("com.app")), nil
					}
				}
				return []byte("ok"), nil
			},
		}
		runner := tlsRunner(srv, android, nil)

		reqID := "00000000-0000-0000-0000-0000000000b1"
		_, err := runner.StartTest(context.Background(), StartRequest{
			RequestID:   reqID,
			Platform:    "android",
			DeviceID:    "serial-X",
			BuildRef:    "build-1",
			BuildDigest: digest,
			BuildURL:    srv.URL + "/builds/app.zip",
			TestPlan:    "com.test/com.test.AndroidJUnitRunner",
		})
		if err != nil {
			t.Fatalf("expected success with relative manifest runner matching expanded plan runner: %v", err)
		}
		waitForResult(t, runner, reqID)
		if installCount != 2 {
			t.Fatalf("expected 2 installs, got %d", installCount)
		}
	})

	t.Run("relative plan runner matches expanded manifest runner", func(t *testing.T) {
		var installCount int
		buildDir := t.TempDir()
		android := &AndroidPlatform{
			BuildDir: buildDir,
			run: func(_ context.Context, name string, args ...string) ([]byte, error) {
				for i, a := range args {
					if a == "install" {
						installCount++
						return []byte("Success"), nil
					}
					if a == "version" {
						return []byte("Android Debug Bridge version 1.0.41"), nil
					}
					if a == "instrument" {
						return []byte("OK (1 test)\n\nINSTRUMENTATION_CODE: -1"), nil
					}
					if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
						apkPath := filepath.Base(args[i+2])
						if strings.Contains(apkPath, "test") {
							return []byte(testManifestXML("com.test", "com.app", "com.test.AndroidJUnitRunner")), nil
						}
						return []byte(appManifestXML("com.app")), nil
					}
				}
				return []byte("ok"), nil
			},
		}
		runner := tlsRunner(srv, android, nil)

		reqID := "00000000-0000-0000-0000-0000000000b2"
		_, err := runner.StartTest(context.Background(), StartRequest{
			RequestID:   reqID,
			Platform:    "android",
			DeviceID:    "serial-X",
			BuildRef:    "build-2",
			BuildDigest: digest,
			BuildURL:    srv.URL + "/builds/app.zip",
			TestPlan:    "com.test/.AndroidJUnitRunner",
		})
		if err != nil {
			t.Fatalf("expected success with relative plan runner matching expanded manifest runner: %v", err)
		}
		waitForResult(t, runner, reqID)
		if installCount != 2 {
			t.Fatalf("expected 2 installs, got %d", installCount)
		}
	})

	t.Run("mismatched runner rejects even after normalization", func(t *testing.T) {
		var installCount int
		buildDir := t.TempDir()
		android := &AndroidPlatform{
			BuildDir: buildDir,
			run: func(_ context.Context, name string, args ...string) ([]byte, error) {
				for i, a := range args {
					if a == "install" {
						installCount++
						return []byte("Success"), nil
					}
					if a == "version" {
						return []byte("Android Debug Bridge version 1.0.41"), nil
					}
					if a == "manifest" && i+1 < len(args) && args[i+1] == "print" && i+2 < len(args) {
						apkPath := filepath.Base(args[i+2])
						if strings.Contains(apkPath, "test") {
							return []byte(testManifestXML("com.test", "com.app", ".WrongRunner")), nil
						}
						return []byte(appManifestXML("com.app")), nil
					}
				}
				return []byte("ok"), nil
			},
		}
		runner := tlsRunner(srv, android, nil)

		reqID := "00000000-0000-0000-0000-0000000000b3"
		_, err := runner.StartTest(context.Background(), StartRequest{
			RequestID:   reqID,
			Platform:    "android",
			DeviceID:    "serial-X",
			BuildRef:    "build-3",
			BuildDigest: digest,
			BuildURL:    srv.URL + "/builds/app.zip",
			TestPlan:    "com.test/.AndroidJUnitRunner",
		})
		if err == nil || !strings.Contains(err.Error(), "does not match") {
			t.Fatalf("expected runner mismatch error, got: %v", err)
		}
		if installCount != 0 {
			t.Fatalf("expected zero installs, got %d", installCount)
		}
	})
}

type provisionBlockPlatform struct {
	availableStarted   chan struct{}
	availableUnblock   chan struct{}
	availableErr       error
	availableIgnoreCtx bool
	verifyStarted      chan struct{}
	verifyUnblock      chan struct{}
	verifyErr          error
	ignoreCtx          bool
	runStarted         chan struct{}
	runUnblock         chan struct{}
	installCount       atomic.Int32
	testCount          atomic.Int32
	runResult          Result
}

func (p *provisionBlockPlatform) Available(ctx context.Context) error {
	if p.availableStarted != nil {
		close(p.availableStarted)
	}
	if p.availableUnblock != nil {
		if p.availableIgnoreCtx {
			<-p.availableUnblock
		} else {
			select {
			case <-p.availableUnblock:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
	return p.availableErr
}
func (p *provisionBlockPlatform) VerifyBuild(ctx context.Context, name string) (BuildPaths, error) {
	if p.verifyStarted != nil {
		close(p.verifyStarted)
	}
	if p.verifyUnblock != nil {
		if p.ignoreCtx {
			<-p.verifyUnblock
		} else {
			select {
			case <-p.verifyUnblock:
			case <-ctx.Done():
				return BuildPaths{}, ctx.Err()
			}
		}
	}
	if p.verifyErr != nil {
		return BuildPaths{}, p.verifyErr
	}
	return BuildPaths{
		ArchivePath:  "/builds/" + name + ".zip",
		AppPath:      "/builds/" + name + "/app.apk",
		TestPath:     "/builds/" + name + "/test.apk",
		ExtractedDir: "/builds/" + name,
	}, nil
}
func (p *provisionBlockPlatform) Install(_ context.Context, _ string, _ BuildPaths) error {
	p.installCount.Add(1)
	return nil
}
func (p *provisionBlockPlatform) RunTest(ctx context.Context, _, _ string, _ BuildPaths) (Result, error) {
	p.testCount.Add(1)
	if p.runStarted != nil {
		close(p.runStarted)
	}
	if p.runUnblock != nil {
		select {
		case <-p.runUnblock:
		case <-ctx.Done():
			return Result{}, ctx.Err()
		}
	}
	return p.runResult, nil
}

func TestDuplicateStartDuringProvisioning(t *testing.T) {
	t.Run("success_one_execution", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			runResult:     Result{Passed: true, Summary: "1 test passed"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000080"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A to start provisioning")
		}

		statusB, errB := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if errB == nil {
			t.Fatalf("B should get error during provisioning, got status=%+v", statusB)
		}
		if !strings.Contains(errB.Error(), "provisioning already in progress") {
			t.Fatalf("B error = %q, want 'provisioning already in progress'", errB.Error())
		}
		if statusB.Running {
			t.Fatal("B must not report Running during provisioning")
		}

		close(plat.verifyUnblock)
		resA := <-aDone
		if resA.err != nil {
			t.Fatalf("A should succeed: %v", resA.err)
		}
		if !resA.status.Running {
			t.Fatal("A should be running after provisioning")
		}

		result := waitForResult(t, runner, reqID)
		if !result.Result.Passed {
			t.Fatalf("expected passed, got: %+v", result.Result)
		}
		if plat.installCount.Load() != 1 {
			t.Fatalf("expected exactly 1 install, got %d", plat.installCount.Load())
		}
		if plat.testCount.Load() != 1 {
			t.Fatalf("expected exactly 1 test execution, got %d", plat.testCount.Load())
		}
	})

	t.Run("failure_no_phantom_running", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			verifyErr:     fmt.Errorf("corrupt archive"),
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000081"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A to start provisioning")
		}

		_, errB := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if errB == nil || !strings.Contains(errB.Error(), "provisioning already in progress") {
			t.Fatalf("B should get provisioning error, got: %v", errB)
		}

		close(plat.verifyUnblock)
		resA := <-aDone
		if resA.err == nil || !strings.Contains(resA.err.Error(), "build verification failed") {
			t.Fatalf("A should fail with verification error, got: %v", resA.err)
		}

		_, pollErr := runner.PollTest(context.Background(), reqID)
		if pollErr == nil || !strings.Contains(pollErr.Error(), "unknown test request") {
			t.Fatalf("Poll after failed provisioning should return unknown, got: %v", pollErr)
		}

		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs after failed provisioning, got %d", plat.installCount.Load())
		}
		if plat.testCount.Load() != 0 {
			t.Fatalf("expected zero executions after failed provisioning, got %d", plat.testCount.Load())
		}
	})

	t.Run("retry_after_failure", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			verifyErr:     fmt.Errorf("corrupt archive"),
			runResult:     Result{Passed: true, Summary: "ok"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000082"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
			})
			aDone <- startResult{s, err}
		}()
		<-plat.verifyStarted
		close(plat.verifyUnblock)
		<-aDone

		plat.verifyErr = nil
		plat.verifyStarted = nil
		plat.verifyUnblock = nil
		status, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if err != nil {
			t.Fatalf("retry should succeed: %v", err)
		}
		if !status.Running {
			t.Fatal("retry should be running")
		}

		result := waitForResult(t, runner, reqID)
		if !result.Result.Passed {
			t.Fatalf("expected passed, got: %+v", result.Result)
		}
		if plat.installCount.Load() != 1 {
			t.Fatalf("expected exactly 1 install, got %d", plat.installCount.Load())
		}
	})

	t.Run("stop_during_provisioning", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			runResult:     Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000083"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(10 * time.Second),
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for provisioning")
		}

		runner.CancelTest(reqID)

		select {
		case res := <-aDone:
			if !res.status.Cancelled {
				t.Fatalf("expected cancelled, got status=%+v err=%v", res.status, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for StartTest after cancel")
		}

		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs after cancel, got %d", plat.installCount.Load())
		}

		status, _ := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if !status.Cancelled {
			t.Fatal("subsequent START should be rejected by precancellation")
		}
	})

	t.Run("expiry_during_provisioning", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			runResult:     Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000084"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(100 * time.Millisecond),
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for provisioning")
		}

		select {
		case res := <-aDone:
			if res.err != nil {
				if !strings.Contains(res.err.Error(), "build verification failed") {
					t.Fatalf("unexpected error: %v", res.err)
				}
			} else if !res.status.Cancelled {
				t.Fatalf("expected cancelled on expiry, got status=%+v", res.status)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for expiry")
		}

		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs after expiry, got %d", plat.installCount.Load())
		}
	})
}

func TestNoConcurrentMapRace(t *testing.T) {
	plat := &provisionBlockPlatform{
		verifyStarted: make(chan struct{}),
		verifyUnblock: make(chan struct{}),
		runResult:     Result{Passed: true, Summary: "ok"},
	}
	runner := NewRunner(plat, nil)
	reqID := "00000000-0000-0000-0000-000000000085"

	bDone := make(chan struct{})
	go func() {
		runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
	}()

	select {
	case <-plat.verifyStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for verify to start")
	}

	go func() {
		defer close(bDone)
		runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
	}()

	select {
	case <-bDone:
	case <-time.After(5 * time.Second):
		t.Fatal("B should return quickly with provisioning error")
	}
	close(plat.verifyUnblock)

	result := waitForResult(t, runner, reqID)
	if !result.Result.Passed {
		t.Fatalf("expected passed, got: %+v", result.Result)
	}
	if plat.installCount.Load() != 1 {
		t.Fatalf("expected exactly 1 install under concurrent access, got %d", plat.installCount.Load())
	}
}

func TestProvisioningCancellationState(t *testing.T) {
	t.Run("stop_during_verify_poll_returns_cancelled", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			runResult:     Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000090"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(10 * time.Second),
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for verify to start")
		}

		pollBefore, _ := runner.PollTest(context.Background(), reqID)
		if !pollBefore.Running {
			t.Fatal("poll during provisioning should report running")
		}

		runner.CancelTest(reqID)

		select {
		case res := <-aDone:
			if !res.status.Cancelled {
				t.Fatalf("expected cancelled, got status=%+v err=%v", res.status, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for StartTest after cancel")
		}

		pollAfter, err := runner.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatalf("poll after cancelled provisioning should not error: %v", err)
		}
		if !pollAfter.Cancelled {
			t.Fatalf("poll should return cancelled, got %+v", pollAfter)
		}
		if pollAfter.Result == nil {
			t.Fatal("cancelled poll should include result")
		}
		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs, got %d", plat.installCount.Load())
		}
		if plat.testCount.Load() != 0 {
			t.Fatalf("expected zero test runs, got %d", plat.testCount.Load())
		}
	})

	t.Run("verifier_success_despite_cancel_no_install", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			ignoreCtx:     true,
			runResult:     Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000091"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(10 * time.Second),
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for verify to start")
		}

		runner.CancelTest(reqID)
		close(plat.verifyUnblock)

		select {
		case res := <-aDone:
			if !res.status.Cancelled {
				t.Fatalf("expected cancelled despite verify success, got status=%+v err=%v", res.status, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for StartTest")
		}

		poll, err := runner.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatalf("poll should succeed: %v", err)
		}
		if !poll.Cancelled {
			t.Fatalf("poll should be cancelled, got %+v", poll)
		}
		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs after cancel-then-verify, got %d", plat.installCount.Load())
		}
		if plat.testCount.Load() != 0 {
			t.Fatalf("expected zero test runs, got %d", plat.testCount.Load())
		}
	})

	t.Run("retry_after_cancelled_provisioning_confirmed", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			runResult:     Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000092"

		aDone := make(chan Status, 1)
		go func() {
			s, _ := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(10 * time.Second),
			})
			aDone <- s
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out")
		}

		runner.CancelTest(reqID)

		select {
		case s := <-aDone:
			if !s.Cancelled {
				t.Fatalf("first START should be cancelled: %+v", s)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out")
		}

		retryStatus, _ := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if !retryStatus.Cancelled {
			t.Fatalf("retry START should return cancelled (confirmed), got %+v", retryStatus)
		}
	})

	t.Run("unknown_id_stays_unknown", func(t *testing.T) {
		t.Parallel()
		runner := NewRunner(&provisionBlockPlatform{
			runResult: Result{Passed: true, Summary: "ok"},
		}, nil)

		_, err := runner.PollTest(context.Background(), "00000000-0000-0000-0000-000000000093")
		if err == nil || !strings.Contains(err.Error(), "unknown test request") {
			t.Fatalf("expected unknown test request error, got: %v", err)
		}
	})

	t.Run("stop_during_available_cancel_confirmed", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			availableStarted: make(chan struct{}),
			availableUnblock: make(chan struct{}),
			runResult:        Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000094"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(10 * time.Second),
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.availableStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Available to start")
		}

		runner.CancelTest(reqID)

		select {
		case res := <-aDone:
			if !res.status.Cancelled {
				t.Fatalf("expected cancelled after Stop during Available, got status=%+v err=%v", res.status, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for StartTest after cancel")
		}

		poll, err := runner.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatalf("poll after cancelled Available should not error: %v", err)
		}
		if !poll.Cancelled {
			t.Fatalf("poll should return cancelled, got %+v", poll)
		}

		runner.CancelTest(reqID)
		poll2, err2 := runner.PollTest(context.Background(), reqID)
		if err2 != nil {
			t.Fatalf("retry cancel poll should not error: %v", err2)
		}
		if !poll2.Cancelled {
			t.Fatalf("retry cancel poll should still be cancelled, got %+v", poll2)
		}

		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs, got %d", plat.installCount.Load())
		}
		if plat.testCount.Load() != 0 {
			t.Fatalf("expected zero test runs, got %d", plat.testCount.Load())
		}

		_, unknownErr := runner.PollTest(context.Background(), "00000000-0000-0000-0000-000000000095")
		if unknownErr == nil || !strings.Contains(unknownErr.Error(), "unknown test request") {
			t.Fatalf("never-seen ID should stay unknown, got: %v", unknownErr)
		}
	})

	t.Run("stop_during_available_error_observed", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			availableStarted:   make(chan struct{}),
			availableUnblock:   make(chan struct{}),
			availableIgnoreCtx: true,
			availableErr:       fmt.Errorf("device disconnected"),
			runResult:          Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-000000000096"

		type startResult struct {
			status Status
			err    error
		}
		aDone := make(chan startResult, 1)
		go func() {
			s, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(10 * time.Second),
			})
			aDone <- startResult{s, err}
		}()

		select {
		case <-plat.availableStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Available")
		}

		runner.CancelTest(reqID)

		stopping, pollErr := runner.PollTest(context.Background(), reqID)
		if pollErr != nil {
			t.Fatalf("poll during Available should not error: %v", pollErr)
		}
		if !stopping.Running {
			t.Fatal("expected Running while blocked in Available")
		}

		close(plat.availableUnblock)

		select {
		case res := <-aDone:
			if !res.status.Cancelled {
				t.Fatalf("expected cancelled despite Available error, got status=%+v err=%v", res.status, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out")
		}

		poll, err := runner.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatalf("poll after unwind should succeed: %v", err)
		}
		if poll.Running {
			t.Fatal("expected Running=false after unwind")
		}
		if !poll.Cancelled {
			t.Fatalf("expected cancelled, got %+v", poll)
		}
		if poll.Result == nil {
			t.Fatal("expected result after unwind")
		}
		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs, got %d", plat.installCount.Load())
		}

		_, unknownErr := runner.PollTest(context.Background(), "00000000-0000-0000-0000-000000000099")
		if unknownErr == nil {
			t.Fatal("never-seen ID should return error")
		}
	})

	t.Run("deadline_only_setup_creates_terminal_run", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			verifyStarted: make(chan struct{}),
			verifyUnblock: make(chan struct{}),
			runResult:     Result{Passed: true, Summary: "should not run"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-0000000000a0"

		aDone := make(chan Status, 1)
		go func() {
			s, _ := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: time.Now().Add(100 * time.Millisecond),
			})
			aDone <- s
		}()

		select {
		case <-plat.verifyStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out")
		}

		select {
		case s := <-aDone:
			if !s.Cancelled {
				t.Fatalf("expected cancelled on deadline, got %+v", s)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out")
		}

		poll, err := runner.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatalf("poll after deadline should succeed: %v", err)
		}
		if !poll.Cancelled || poll.Result == nil {
			t.Fatalf("expected cancelled with result, got %+v", poll)
		}
		if plat.installCount.Load() != 0 {
			t.Fatalf("expected zero installs, got %d", plat.installCount.Load())
		}
	})

	t.Run("normal_completion_reaped_by_start_traffic", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			runResult: Result{Passed: true, Summary: "ok"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-0000000000a1"

		status, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if err != nil {
			t.Fatal(err)
		}
		if !status.Running {
			t.Fatal("expected running")
		}

		result := waitForResult(t, runner, reqID)
		if !result.Result.Passed {
			t.Fatalf("expected passed: %+v", result.Result)
		}

		runner.mu.Lock()
		rn := runner.runs[reqID]
		rn.mu.Lock()
		rn.reapAfter = time.Now().Add(-time.Second)
		rn.mu.Unlock()
		runner.mu.Unlock()

		otherID := "00000000-0000-0000-0000-0000000000a2"
		runner.StartTest(context.Background(), StartRequest{
			RequestID: otherID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})

		_, err = runner.PollTest(context.Background(), reqID)
		if err == nil || !strings.Contains(err.Error(), "unknown test request") {
			t.Fatalf("expected reaped after sweep, got: %v", err)
		}
	})

	t.Run("completion_survives_sweep_within_window", func(t *testing.T) {
		t.Parallel()
		plat := &provisionBlockPlatform{
			runResult: Result{Passed: true, Summary: "ok"},
		}
		runner := NewRunner(plat, nil)
		reqID := "00000000-0000-0000-0000-0000000000a3"

		_, err := runner.StartTest(context.Background(), StartRequest{
			RequestID: reqID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})
		if err != nil {
			t.Fatal(err)
		}

		result := waitForResult(t, runner, reqID)
		if !result.Result.Passed {
			t.Fatalf("expected passed: %+v", result.Result)
		}

		otherID := "00000000-0000-0000-0000-0000000000a4"
		runner.StartTest(context.Background(), StartRequest{
			RequestID: otherID, Platform: "android", DeviceID: "serial-X",
			BuildRef: "build-1", TestPlan: "com.test/runner",
		})

		poll, err := runner.PollTest(context.Background(), reqID)
		if err != nil {
			t.Fatalf("poll within retention should succeed: %v", err)
		}
		if poll.Result == nil || !poll.Result.Passed {
			t.Fatalf("expected passed result: %+v", poll)
		}
	})

	t.Run("simultaneous_stop_and_completion_no_race", func(t *testing.T) {
		t.Parallel()
		for iter := 0; iter < 50; iter++ {
			plat := &provisionBlockPlatform{
				runStarted: make(chan struct{}),
				runUnblock: make(chan struct{}),
				runResult:  Result{Passed: true, Summary: "ok"},
			}
			runner := NewRunner(plat, nil)
			reqID := fmt.Sprintf("00000000-0000-0000-0000-1000000000%02x", iter)

			_, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
			})
			if err != nil {
				t.Fatal(err)
			}

			select {
			case <-plat.runStarted:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for RunTest")
			}

			stopDone := make(chan struct{})
			go func() {
				runner.CancelTest(reqID)
				close(stopDone)
			}()
			close(plat.runUnblock)

			s := waitForResult(t, runner, reqID)
			if s.Result == nil {
				t.Fatal("expected result")
			}
			select {
			case <-stopDone:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for Stop to complete")
			}
		}
	})

	t.Run("approval_retention_survives_past_one_hour", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			plat := &provisionBlockPlatform{
				runResult: Result{Passed: true, Summary: "all 5 tests passed"},
			}
			runner := NewRunner(plat, nil)
			reqID := "00000000-0000-0000-0000-0000000000b0"
			approvalExpiry := time.Now().Add(2 * time.Hour)

			status, err := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: approvalExpiry,
			})
			if err != nil {
				t.Fatal(err)
			}
			if !status.Running {
				t.Fatal("expected running")
			}

			synctest.Wait()

			poll, err := runner.PollTest(context.Background(), reqID)
			if err != nil {
				t.Fatalf("poll after completion: %v", err)
			}
			if poll.Result == nil || !poll.Result.Passed {
				t.Fatalf("expected passed result: %+v", poll)
			}
			if plat.installCount.Load() != 1 {
				t.Fatalf("expected 1 install, got %d", plat.installCount.Load())
			}
			if plat.testCount.Load() != 1 {
				t.Fatalf("expected 1 test run, got %d", plat.testCount.Load())
			}

			time.Sleep(61 * time.Minute)

			replay, replayErr := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: approvalExpiry,
			})
			synctest.Wait()
			if replayErr != nil {
				t.Fatal(replayErr)
			}
			if replay.Result == nil || !replay.Result.Passed {
				t.Fatalf("replay at +61m should return existing result: %+v", replay)
			}
			if plat.installCount.Load() != 1 {
				t.Fatalf("replay should not reinstall, got %d installs", plat.installCount.Load())
			}
			if plat.testCount.Load() != 1 {
				t.Fatalf("replay should not re-execute, got %d test runs", plat.testCount.Load())
			}

			latePoll, _ := runner.PollTest(context.Background(), reqID)
			if latePoll.Running || latePoll.Result == nil || !latePoll.Result.Passed {
				t.Fatalf("late poll should return running=false with result: %+v", latePoll)
			}

			runner.CancelTest(reqID)
			cancel1, _ := runner.PollTest(context.Background(), reqID)
			if cancel1.Running {
				t.Fatal("cancel poll should have running=false")
			}
			if !cancel1.Cancelled {
				t.Fatal("cancel poll should have cancelled=true")
			}
			if cancel1.Result == nil {
				t.Fatal("cancel poll should include result for Cloud confirmation")
			}

			runner.CancelTest(reqID)
			cancel2, _ := runner.PollTest(context.Background(), reqID)
			if cancel2.Running {
				t.Fatal("repeated cancel poll should have running=false")
			}
			if !cancel2.Cancelled {
				t.Fatal("repeated cancel poll should stay confirmed")
			}
			if cancel2.Result == nil {
				t.Fatal("repeated cancel poll should include result")
			}

			unknownID := "00000000-0000-0000-0000-0000000000ff"
			unknownPoll, unknownErr := runner.PollTest(context.Background(), unknownID)
			if unknownErr == nil {
				t.Fatalf("never-seen ID should return error, got %+v", unknownPoll)
			}

			time.Sleep(60 * time.Minute)

			cleanupReplay, cleanupErr := runner.StartTest(context.Background(), StartRequest{
				RequestID: reqID, Platform: "android", DeviceID: "serial-X",
				BuildRef: "build-1", TestPlan: "com.test/runner",
				ExpiresAt: approvalExpiry,
			})
			synctest.Wait()
			if cleanupErr != nil {
				t.Fatalf("cleanup START error: %v", cleanupErr)
			}
			if !cleanupReplay.Cancelled {
				t.Fatalf("cleanup START should return cancelled (from precancelled): %+v", cleanupReplay)
			}
			if plat.installCount.Load() != 1 {
				t.Fatalf("cleanup should not reinstall, got %d", plat.installCount.Load())
			}
			if plat.testCount.Load() != 1 {
				t.Fatalf("cleanup should not re-execute, got %d", plat.testCount.Load())
			}

			_, reapedErr := runner.PollTest(context.Background(), reqID)
			if reapedErr == nil || !strings.Contains(reapedErr.Error(), "unknown test request") {
				t.Fatalf("run entry should be reaped after approval expiry, got: %v", reapedErr)
			}
		})
	})
}

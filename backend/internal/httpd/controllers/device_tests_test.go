package controllers_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/devicetest"
)

type routerFakePlatform struct {
	runResult devicetest.Result
	mu        sync.Mutex
	gate      chan struct{}
}

func (f *routerFakePlatform) Available(_ context.Context) error { return nil }

func (f *routerFakePlatform) VerifyBuild(_ context.Context, localName string) (devicetest.BuildPaths, error) {
	return devicetest.BuildPaths{
		ArchivePath:  "/builds/" + localName + ".zip",
		AppPath:      "/builds/" + localName + "/app.apk",
		TestPath:     "/builds/" + localName + "/test.apk",
		ExtractedDir: "/builds/" + localName,
	}, nil
}

func (f *routerFakePlatform) Install(_ context.Context, _ string, _ devicetest.BuildPaths) error {
	return nil
}

func (f *routerFakePlatform) RunTest(ctx context.Context, _, _ string, _ devicetest.BuildPaths) (devicetest.Result, error) {
	if f.gate != nil {
		select {
		case <-f.gate:
		case <-ctx.Done():
			return devicetest.Result{}, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.runResult, nil
}

func makeControllerTestZip(t *testing.T, files map[string][]byte) []byte {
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

func fakeControllerApkAnalyzer(t *testing.T, appPkg, testPkg, targetPkg, runner string) string {
	t.Helper()
	appXML := `<?xml version="1.0" encoding="utf-8"?><manifest package="` + appPkg + `"></manifest>`
	testXML := `<?xml version="1.0" encoding="utf-8"?><manifest package="` + testPkg + `" xmlns:android="http://schemas.android.com/apk/res/android"><instrumentation android:name="` + runner + `" android:targetPackage="` + targetPkg + `"/></manifest>`
	script := "#!/bin/sh\nbase=$(basename \"$3\")\ncase \"$base\" in\n  *test*)\n    printf '%s' '" + testXML + "'\n    ;;\n  *)\n    printf '%s' '" + appXML + "'\n    ;;\nesac\n"
	path := filepath.Join(t.TempDir(), "apkanalyzer")
	os.WriteFile(path, []byte(script), 0o755)
	return path
}

func deviceTestRouter(runner *devicetest.Runner) http.Handler {
	r := chi.NewRouter()
	c := &controllers.DeviceTestsController{Runner: runner}
	c.Register(r)
	return r
}

func TestDeviceTestControllerDispatchAndPoll(t *testing.T) {
	android := &routerFakePlatform{
		runResult: devicetest.Result{
			Passed:  true,
			Summary: "2 tests passed on serial-XYZ",
		},
	}
	runner := devicetest.NewRunner(android, nil)
	handler := deviceTestRouter(runner)

	body := `{"requestId":"00000000-0000-0000-0000-000000000101","platform":"android","buildRef":"pr-42","testPlan":"com.test/runner","deviceId":"serial-XYZ"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("dispatch: status = %d, want 202; body = %s", rec.Code, rec.Body.String())
	}
	var status devicetest.Status
	json.Unmarshal(rec.Body.Bytes(), &status)
	if !status.Running {
		t.Fatal("dispatch should return running")
	}

	// Poll until result.
	for i := 0; i < 100; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/device-tests?requestId=00000000-0000-0000-0000-000000000101", nil)
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			break
		}
		if rec.Code != http.StatusAccepted {
			t.Fatalf("poll: unexpected status %d; body = %s", rec.Code, rec.Body.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("poll: never completed; last status = %d", rec.Code)
	}
	json.Unmarshal(rec.Body.Bytes(), &status)
	if status.Result == nil || !status.Result.Passed {
		t.Fatalf("expected passed result, got: %+v", status)
	}
	if status.Result.Summary != "2 tests passed on serial-XYZ" {
		t.Fatalf("summary = %q", status.Result.Summary)
	}
}

func TestDeviceTestControllerNilRunner501(t *testing.T) {
	r := chi.NewRouter()
	c := &controllers.DeviceTestsController{}
	c.Register(r)

	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(`{"requestId":"00000000-0000-0000-0000-000000000102","platform":"android","buildRef":"b","testPlan":"t","deviceId":"d"}`))
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("nil runner: status = %d, want 501", rec.Code)
	}
}

func TestDeviceTestControllerMissingBuild(t *testing.T) {
	android := &routerFakePlatform{}
	runner := devicetest.NewRunner(android, nil)
	handler := deviceTestRouter(runner)

	body := `{"requestId":"00000000-0000-0000-0000-000000000103","platform":"android","testPlan":"com.test/runner","deviceId":"serial-X"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(body))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code < 400 {
		t.Fatalf("missing build should fail: status = %d; body = %s", rec.Code, rec.Body.String())
	}
}

func TestDeviceTestControllerPollMissingRequestId(t *testing.T) {
	runner := devicetest.NewRunner(&routerFakePlatform{}, nil)
	handler := deviceTestRouter(runner)

	req := httptest.NewRequest(http.MethodPost, "/device-tests", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing requestId: status = %d, want 400", rec.Code)
	}
}

func TestDeviceTestControllerFirstRunWithBuildProvisioning(t *testing.T) {
	zipContent := makeControllerTestZip(t, map[string][]byte{
		"app.apk":  []byte("trusted-app"),
		"test.apk": []byte("trusted-test"),
	})
	h := sha256.Sum256(zipContent)
	digest := "sha256:" + hex.EncodeToString(h[:])

	artifactServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer artifactServer.Close()

	buildDir := t.TempDir()
	fakeADB := filepath.Join(t.TempDir(), "adb")
	os.WriteFile(fakeADB, []byte(`#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    version) echo "Android Debug Bridge version 1.0.41"; exit 0 ;;
    install) echo "Success"; exit 0 ;;
    instrument)
      echo "OK (1 test)"
      echo ""
      echo "INSTRUMENTATION_CODE: -1"
      exit 0 ;;
  esac
done
`), 0o755)

	fakeAnalyzer := fakeControllerApkAnalyzer(t, "com.example.app", "com.example.test", "com.example.app", "InstrumentationTestRunner")
	android := &devicetest.AndroidPlatform{BuildDir: buildDir, ADBPath: fakeADB, ApkAnalyzerPath: fakeAnalyzer}
	runner := devicetest.NewRunner(android, nil)
	srvURL, _ := url.Parse(artifactServer.URL)
	runner.TrustedArtifactHost = srvURL.Host
	runner.HTTPClient = artifactServer.Client()
	handler := deviceTestRouter(runner)

	body := `{"requestId":"00000000-0000-0000-0000-000000000104","platform":"android","buildRef":"pr-99-abc","buildDigest":"` + digest + `","buildURL":"` + artifactServer.URL + `/builds/pr-99-abc.zip","testPlan":"com.example.test/InstrumentationTestRunner","deviceId":"serial-FIRST"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("first-run dispatch: status = %d, want 202; body = %s", rec.Code, rec.Body.String())
	}

	localName := "build-00000000-0000-0000-0000-000000000104"
	appAPK := filepath.Join(buildDir, localName, "app.apk")
	if _, err := os.Stat(appAPK); err != nil {
		t.Fatalf("app APK not extracted at %s: %v", appAPK, err)
	}
	testAPK := filepath.Join(buildDir, localName, "test.apk")
	if _, err := os.Stat(testAPK); err != nil {
		t.Fatalf("test APK not extracted at %s: %v", testAPK, err)
	}

	for i := 0; i < 100; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/device-tests?requestId=00000000-0000-0000-0000-000000000104", nil)
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("poll: never completed; last status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var status devicetest.Status
	json.Unmarshal(rec.Body.Bytes(), &status)
	if status.Result == nil {
		t.Fatal("expected result")
	}
	if !status.Result.Passed {
		t.Fatalf("expected pass, got: %+v", status.Result)
	}
}

func TestDeviceTestControllerFirstRunDigestMismatch(t *testing.T) {
	zipContent := makeControllerTestZip(t, map[string][]byte{
		"app.apk":  []byte("real-app"),
		"test.apk": []byte("real-test"),
	})
	wrongDigest := "sha256:0000000000000000000000000000000000000000000000000000000000000000"

	artifactServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(zipContent)
	}))
	defer artifactServer.Close()

	buildDir := t.TempDir()
	android := &devicetest.AndroidPlatform{BuildDir: buildDir}
	runner := devicetest.NewRunner(android, nil)
	srvURL2, _ := url.Parse(artifactServer.URL)
	runner.TrustedArtifactHost = srvURL2.Host
	runner.HTTPClient = artifactServer.Client()
	handler := deviceTestRouter(runner)

	body := `{"requestId":"00000000-0000-0000-0000-000000000105","platform":"android","buildRef":"bad-ref","buildDigest":"` + wrongDigest + `","buildURL":"` + artifactServer.URL + `/builds/bad-ref.zip","testPlan":"com.test/runner","deviceId":"serial-X"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code < 400 {
		t.Fatalf("digest mismatch should fail: status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000105.zip")); err == nil {
		t.Fatal("mismatched artifact should have been cleaned up")
	}
}

func TestDeviceTestControllerCancelInFlight(t *testing.T) {
	gate := make(chan struct{})
	android := &routerFakePlatform{
		runResult: devicetest.Result{Passed: true, Summary: "ok"},
		gate:      gate,
	}
	runner := devicetest.NewRunner(android, nil)
	handler := deviceTestRouter(runner)

	startBody := `{"requestId":"00000000-0000-0000-0000-000000000201","platform":"android","buildRef":"b","testPlan":"com.test/runner","deviceId":"serial-X"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(startBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("start: status = %d, body = %s", rec.Code, rec.Body.String())
	}

	cancelBody := `{"action":"cancel","requestId":"00000000-0000-0000-0000-000000000201"}`
	req = httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(cancelBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel: status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var resp map[string]json.RawMessage
	json.Unmarshal(rec.Body.Bytes(), &resp)
	if string(resp["cancelled"]) != "true" {
		t.Fatal("cancel response must include cancelled:true")
	}
	if string(resp["running"]) != "true" {
		t.Fatalf("in-flight cancel should report running:true, got %s", string(resp["running"]))
	}
	if _, hasResult := resp["result"]; hasResult {
		t.Fatal("in-flight cancel should not include result")
	}
	close(gate)
}

func TestDeviceTestControllerCancelAfterCompletion(t *testing.T) {
	android := &routerFakePlatform{
		runResult: devicetest.Result{Passed: true, Summary: "all passed"},
	}
	runner := devicetest.NewRunner(android, nil)
	handler := deviceTestRouter(runner)

	startBody := `{"requestId":"00000000-0000-0000-0000-000000000202","platform":"android","buildRef":"b","testPlan":"com.test/runner","deviceId":"serial-X"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(startBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	for i := 0; i < 100; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/device-tests?requestId=00000000-0000-0000-0000-000000000202", nil)
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	cancelBody := `{"action":"cancel","requestId":"00000000-0000-0000-0000-000000000202"}`
	req = httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(cancelBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel after completion: status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var resp map[string]json.RawMessage
	json.Unmarshal(rec.Body.Bytes(), &resp)
	if string(resp["cancelled"]) != "true" {
		t.Fatal("cancel response must include cancelled:true")
	}
	if string(resp["running"]) != "false" {
		t.Fatalf("completed cancel should report running:false, got %s", string(resp["running"]))
	}
	if _, hasResult := resp["result"]; !hasResult {
		t.Fatal("cancel after completion must include the result as evidence")
	}
	var result devicetest.Result
	json.Unmarshal(resp["result"], &result)
	if !result.Passed || result.Summary != "all passed" {
		t.Fatalf("result = %+v, want passed with 'all passed'", result)
	}
}

func TestDeviceTestControllerCancelUnknownRequest(t *testing.T) {
	runner := devicetest.NewRunner(&routerFakePlatform{}, nil)
	handler := deviceTestRouter(runner)

	cancelBody := `{"action":"cancel","requestId":"00000000-0000-0000-0000-000000000203"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(cancelBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel unknown: status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var resp map[string]json.RawMessage
	json.Unmarshal(rec.Body.Bytes(), &resp)
	if string(resp["cancelled"]) != "true" {
		t.Fatal("cancel unknown should return cancelled:true")
	}
	if _, hasRunning := resp["running"]; hasRunning {
		t.Fatalf("unknown cancel must omit running field, got %s", string(resp["running"]))
	}
	if _, hasResult := resp["result"]; hasResult {
		t.Fatal("unknown cancel must omit result field")
	}
}

func TestDeviceTestControllerCancelMissingRequestID(t *testing.T) {
	runner := devicetest.NewRunner(&routerFakePlatform{}, nil)
	handler := deviceTestRouter(runner)

	cancelBody := `{"action":"cancel"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(cancelBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("cancel with no ID: status = %d, want 400, body = %s", rec.Code, rec.Body.String())
	}
}

func TestDeviceTestControllerCancelRetryStillCancelled(t *testing.T) {
	gate := make(chan struct{})
	android := &routerFakePlatform{
		runResult: devicetest.Result{Passed: false, Summary: "cancelled"},
		gate:      gate,
	}
	runner := devicetest.NewRunner(android, nil)
	handler := deviceTestRouter(runner)

	startBody := `{"requestId":"00000000-0000-0000-0000-000000000204","platform":"android","buildRef":"b","testPlan":"com.test/runner","deviceId":"serial-X"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(startBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	cancelBody := `{"action":"cancel","requestId":"00000000-0000-0000-0000-000000000204"}`
	for i := 0; i < 3; i++ {
		req = httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(cancelBody))
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("retry cancel %d: status = %d", i, rec.Code)
		}
		var resp map[string]json.RawMessage
		json.Unmarshal(rec.Body.Bytes(), &resp)
		if string(resp["cancelled"]) != "true" {
			t.Fatalf("retry cancel %d: expected cancelled:true", i)
		}
		if _, hasRunning := resp["running"]; !hasRunning {
			t.Fatalf("retry cancel %d: response must include running field for a known request", i)
		}
	}
	close(gate)
}

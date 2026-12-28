package controllers_test

import (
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
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/devicetest"
)

type routerFakePlatform struct {
	runResult devicetest.Result
	buildPath string
}

func (f *routerFakePlatform) Available(_ context.Context) error { return nil }

func (f *routerFakePlatform) VerifyBuild(_ context.Context, buildRef string) (string, error) {
	if f.buildPath != "" {
		return f.buildPath, nil
	}
	return "/builds/" + buildRef, nil
}

func (f *routerFakePlatform) Install(_ context.Context, _, _ string) error { return nil }

func (f *routerFakePlatform) RunTest(_ context.Context, _, _ string) (devicetest.Result, error) {
	return f.runResult, nil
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
	apkContent := []byte("trusted-apk-artifact-content")
	h := sha256.Sum256(apkContent)
	digest := "sha256:" + hex.EncodeToString(h[:])

	artifactServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(apkContent)
	}))
	defer artifactServer.Close()

	buildDir := t.TempDir()
	android := &devicetest.AndroidPlatform{BuildDir: buildDir}
	runner := devicetest.NewRunner(android, nil)
	srvURL, _ := url.Parse(artifactServer.URL)
	runner.TrustedArtifactHost = srvURL.Host
	runner.HTTPClient = artifactServer.Client()
	handler := deviceTestRouter(runner)

	body := `{"requestId":"00000000-0000-0000-0000-000000000104","platform":"android","buildRef":"pr-99-abc","buildDigest":"` + digest + `","buildURL":"` + artifactServer.URL + `/builds/pr-99-abc.apk","testPlan":"com.example.test/InstrumentationTestRunner","deviceId":"serial-FIRST"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("first-run dispatch: status = %d, want 202; body = %s", rec.Code, rec.Body.String())
	}

	artifact := filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000104.apk")
	data, err := os.ReadFile(artifact)
	if err != nil {
		t.Fatalf("artifact not provisioned at %s: %v", artifact, err)
	}
	if string(data) != string(apkContent) {
		t.Fatal("artifact content mismatch")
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
}

func TestDeviceTestControllerFirstRunDigestMismatch(t *testing.T) {
	apkContent := []byte("real-artifact")
	wrongDigest := "sha256:0000000000000000000000000000000000000000000000000000000000000000"

	artifactServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(apkContent)
	}))
	defer artifactServer.Close()

	buildDir := t.TempDir()
	android := &devicetest.AndroidPlatform{BuildDir: buildDir}
	runner := devicetest.NewRunner(android, nil)
	srvURL2, _ := url.Parse(artifactServer.URL)
	runner.TrustedArtifactHost = srvURL2.Host
	runner.HTTPClient = artifactServer.Client()
	handler := deviceTestRouter(runner)

	body := `{"requestId":"00000000-0000-0000-0000-000000000105","platform":"android","buildRef":"bad-ref","buildDigest":"` + wrongDigest + `","buildURL":"` + artifactServer.URL + `/builds/bad-ref.apk","testPlan":"com.test/runner","deviceId":"serial-X"}`
	req := httptest.NewRequest(http.MethodPost, "/device-tests", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code < 400 {
		t.Fatalf("digest mismatch should fail: status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(buildDir, "build-00000000-0000-0000-0000-000000000105.apk")); err == nil {
		t.Fatal("mismatched artifact should have been cleaned up")
	}
}

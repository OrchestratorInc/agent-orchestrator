package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type deviceCapture struct {
	method, path, body, capability string
	// requests logs every device call as "METHOD path?query body".
	requests []string
}

func deviceServer(t *testing.T, status int, respBody string) (*httptest.Server, *deviceCapture) {
	t.Helper()
	capture := &deviceCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
			w.WriteHeader(http.StatusNoContent) // CLI telemetry, not a device call
			return
		}
		capture.method, capture.path, capture.body = r.Method, r.URL.Path, string(raw)
		capture.capability = r.Header.Get(browserCapabilityHeader)
		capture.requests = append(capture.requests, strings.TrimSpace(r.Method+" "+r.URL.RequestURI()+" "+string(raw)))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, respBody)
	}))
	t.Cleanup(srv.Close)
	return srv, capture
}

const leaseJSON = `{"lease":{"sessionId":"aa-47","provider":"local","reason":"Runs on this machine",
"device":{"id":"UDID-1","name":"iPhone 17 Pro","platform":"ios","version":"iOS 26.5","booted":true},
"agentDevice":{"command":"/ao/devices/leases/aa-47/agent-device","args":[]}}}`

func TestDeviceOpen_PrintsPinnedDriverInvocation(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-1")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "open", "--platform", "ios")
	if err != nil {
		t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/aa-47/device/open" {
		t.Fatalf("request = %s %s", capture.method, capture.path)
	}
	if capture.body != `{"platform":"ios"}` || capture.capability != "cap-1" {
		t.Fatalf("body = %q capability = %q", capture.body, capture.capability)
	}
	for _, want := range []string{
		"Opened iPhone 17 Pro (iOS 26.5) via local: Runs on this machine.",
		"Device id: UDID-1 (aim builds at it: --device UDID-1 or -destination id=UDID-1).",
		"/ao/devices/leases/aa-47/agent-device snapshot -i\n",
		"already bound to this session's device",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestDeviceOpen_Validation(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "open", "--platform", "windows")
	var usage usageError
	if !errors.As(err, &usage) {
		t.Fatalf("err = %v, want a usage error", err)
	}
	if capture.path != "" {
		t.Fatalf("daemon contacted for an invalid platform: %s %s", capture.method, capture.path)
	}

	t.Setenv("AO_SESSION_ID", "")
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "open"); !errors.As(err, &usage) {
		t.Fatalf("err outside a session = %v, want a usage error", err)
	}
}

func TestDeviceInstall_SendsAbsolutePath(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)
	t.Chdir(t.TempDir())

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "install", "build/App.app")
	if err != nil {
		t.Fatal(err)
	}
	var sent struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(capture.body), &sent); err != nil {
		t.Fatalf("request body %q: %v", capture.body, err)
	}
	// Compare as paths, not text: Windows sends backslashes and a drive letter.
	if capture.path != "/api/v1/sessions/aa-47/device/install" || !filepath.IsAbs(sent.Path) || filepath.Base(sent.Path) != "App.app" || filepath.Base(filepath.Dir(sent.Path)) != "build" {
		t.Fatalf("request = %s %s", capture.path, capture.body)
	}
	if !strings.Contains(out, "on iPhone 17 Pro") {
		t.Fatalf("output = %q", out)
	}
}

func TestDeviceOpen_SurfacesDaemonError(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, _ := deviceServer(t, http.StatusConflict, `{"error":{"code":"DEVICES_DISABLED","message":"Device support is off."}}`)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "open")
	var apiErr apiResponseError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusConflict {
		t.Fatalf("err = %v, want the daemon's 409", err)
	}
}

func TestDeviceStatus_ListsPlatformsAndLeases(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, `{"available":true,"enabled":true,"state":"ready",
"platforms":[{"platform":"ios","available":true},{"platform":"android","available":false,"reason":"Install the Android SDK."}],
"devices":[{"id":"UDID-1","name":"iPhone 17 Pro","platform":"ios","version":"iOS 26.5","booted":true}],
"leases":[{"sessionId":"aa-47","provider":"local","reason":"r","device":{"id":"UDID-1","name":"iPhone 17 Pro","platform":"ios","booted":true},"agentDevice":{"command":"","args":[]}}]}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "status")
	if err != nil {
		t.Fatal(err)
	}
	if capture.path != "/api/v1/devices" {
		t.Fatalf("path = %s", capture.path)
	}
	for _, want := range []string{"Device support: ready", "android  unavailable: Install the Android SDK.", "[booted, leased to aa-47]"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

// adb without the emulator tools: status says phones still open, and how.
func TestDeviceStatusSaysWhenOnlyPhonesCanBeUsed(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := deviceServer(t, http.StatusOK, `{"available":true,"enabled":true,"state":"ready",
"platforms":[{"platform":"android","available":false,"reason":"Missing avdmanager.","phones":true}],"devices":[],"leases":[]}`)
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "status")
	if err != nil {
		t.Fatal(err)
	}
	if want := "android  connected phones only (open one with --device <serial>): Missing avdmanager."; !strings.Contains(out, want) {
		t.Fatalf("output missing %q:\n%s", want, out)
	}
}

// A sleeping device reads as asleep, and a stopped emulator (listed by its AVD
// name, leased under its old serial) still names its session.
func TestDeviceStatus_ShowsSleepingAndStoppedLeasedDevices(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := deviceServer(t, http.StatusOK, `{"available":true,"enabled":true,"state":"ready",
"platforms":[{"platform":"ios","available":true},{"platform":"android","available":true}],
"devices":[{"id":"UDID-1","name":"iPhone 17 Pro","platform":"ios","booted":false},{"id":"Pixel_9","name":"Pixel_9","platform":"android","booted":false},
{"id":"pixel","name":"pixel","platform":"android","booted":false},{"id":"emulator-5556","name":"other","platform":"android","booted":true}],
"leases":[{"sessionId":"aa-47","provider":"local","reason":"r","suspended":true,"device":{"id":"UDID-1","name":"iPhone 17 Pro","platform":"ios"},"agentDevice":{"command":"","args":[]}},
{"sessionId":"aa-49","suspended":true,"device":{"id":"emulator-5556","name":"pixel","platform":"android"}},
{"sessionId":"aa-48","provider":"local","reason":"r","device":{"id":"emulator-5554","name":"Pixel_9","platform":"android"},"agentDevice":{"command":"","args":[]}}]}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "status")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"iPhone 17 Pro  [asleep, leased to aa-47]",
		"Pixel_9  [off, leased to aa-48]",
		"pixel  [asleep, leased to aa-49]",
		"other  [booted] emulator-5556",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestDeviceClose_SaysWhenThereIsNothingToRelease(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, `{"lease":null}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "close")
	if err != nil {
		t.Fatal(err)
	}
	if capture.method != http.MethodGet || capture.path != "/api/v1/sessions/aa-47/device" {
		t.Fatalf("request = %s %s, want only the lease read", capture.method, capture.path)
	}
	if strings.TrimSpace(out) != "This session has no device." {
		t.Fatalf("output = %q", out)
	}
}

func TestDeviceClose_NamesThePlatformItHasNoDeviceOf(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, `{"lease":null}`)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "close", "--platform", "android")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(capture.requests, []string{"GET /api/v1/sessions/aa-47/device?platform=android"}) {
		t.Fatalf("requests = %q, want only the android lease read", capture.requests)
	}
	if strings.TrimSpace(out) != "This session has no Android device." {
		t.Fatalf("output = %q", out)
	}
}

func TestDeviceClose_ReleasesAHeldDevice(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "close", "--shutdown")
	if err != nil {
		t.Fatal(err)
	}
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/aa-47/device/close" || capture.body != `{"shutdown":true}` {
		t.Fatalf("request = %s %s %s", capture.method, capture.path, capture.body)
	}
	if !strings.Contains(out, "Released") {
		t.Fatalf("output = %q", out)
	}
}

// Devices that could not be listed are an error, not an empty machine.
func TestDeviceStatus_FailsWhenTheDevicesCannotBeListed(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, _ := deviceServer(t, http.StatusOK, `{"available":true,"enabled":true,"state":"ready","error":"list devices: Failed to run avdmanager","platforms":[],"devices":[],"leases":[]}`)
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "status")
	if err == nil {
		t.Fatalf("status exited 0 although listing failed:\n%s", out)
	}
	if !strings.Contains(out, "Failed to run avdmanager") {
		t.Fatalf("output does not say why:\n%s", out)
	}
}

func TestDeviceStatusSaysHowToTurnSupportOn(t *testing.T) {
	for _, tc := range []struct {
		status deviceStatusDTO
		want   string
	}{
		{deviceStatusDTO{Available: true, Enabled: false, State: "off"}, "ao device setup"},
		{deviceStatusDTO{Available: true, Enabled: true, State: "ready"}, "Device support: ready"},
	} {
		var out strings.Builder
		if err := writeDeviceStatus(&out, tc.status, false); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), tc.want) {
			t.Errorf("status %+v printed %q, want it to mention %q", tc.status, out.String(), tc.want)
		}
	}
}

// A phone that cannot be used says why instead of reading as switched off.
func TestDeviceStatusSaysWhyAPhoneCannotBeUsed(t *testing.T) {
	var status deviceStatusDTO
	raw := `{"available":true,"enabled":true,"state":"ready","platforms":[],"leases":[],"devices":[
{"id":"69101XEA33V537","name":"Google Pixel 10a","platform":"android","booted":false,"physical":true,"problem":"unauthorized"},
{"id":"Pixel_9","name":"Pixel_9","platform":"android","booted":false}]}`
	if err := json.Unmarshal([]byte(raw), &status); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := writeDeviceStatus(&out, status, false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "Google Pixel 10a  [unauthorized]") || !strings.Contains(out.String(), "Pixel_9  [off]") {
		t.Fatalf("status output:\n%s", out.String())
	}
}

// --platform picks which of the session's devices a command means: the read
// and the release both name it.
func TestDeviceClose_NamesThePlatform(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)

	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "close", "--platform", "android"); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"GET /api/v1/sessions/aa-47/device?platform=android",
		`POST /api/v1/sessions/aa-47/device/close {"platform":"android","shutdown":false}`,
	}
	if !slices.Equal(capture.requests, want) {
		t.Fatalf("requests = %q, want %q", capture.requests, want)
	}
}

func TestDeviceInstall_NamesThePlatform(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)

	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "launch", "com.example", "--platform", "ios"); err != nil {
		t.Fatal(err)
	}
	if capture.body != `{"appId":"com.example","platform":"ios"}` {
		t.Fatalf("launch body = %s", capture.body)
	}
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "install", "App.app", "--platform", "windows")
	var usage usageError
	if !errors.As(err, &usage) {
		t.Fatalf("install with an unknown platform = %v, want a usage error", err)
	}
}

// With two devices, status-style reads print both of the session's devices.
func TestDeviceDTOReadsBothLeases(t *testing.T) {
	var held sessionDeviceDTO
	raw := `{"lease":{"sessionId":"aa-47","device":{"id":"emulator-5554","name":"pixel","platform":"android"},"agentDevice":{"command":"/a","args":[]}},
"leases":[{"sessionId":"aa-47","device":{"id":"UDID-1","name":"iPhone","platform":"ios"},"agentDevice":{"command":"/i","args":[]}},
{"sessionId":"aa-47","device":{"id":"emulator-5554","name":"pixel","platform":"android"},"agentDevice":{"command":"/a","args":[]}}]}`
	if err := json.Unmarshal([]byte(raw), &held); err != nil {
		t.Fatal(err)
	}
	if len(held.Leases) != 2 || held.Lease == nil || held.Lease.Device.Platform != "android" {
		t.Fatalf("decoded %+v", held)
	}
}

// A connected phone is the user's own: the agent is told so, and what to
// leave alone on it.
func TestWriteDeviceLease_SaysAPhoneIsTheUsers(t *testing.T) {
	lease := &deviceLeaseDTO{SessionID: "aa-47", Provider: "local", Reason: "Runs on this machine",
		Device: deviceSummaryDTO{ID: "69101XEA33V537", Name: "Google Pixel 10a", Platform: "android", Booted: true, Physical: true}}
	var phone strings.Builder
	if err := writeDeviceLease(&phone, sessionDeviceDTO{Lease: lease}, false, true); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(phone.String(), "the user's own phone") || !strings.Contains(phone.String(), "ANDROID_SERIAL=69101XEA33V537") {
		t.Fatalf("phone lease output:\n%s", phone.String())
	}
	lease.Device = deviceSummaryDTO{ID: "emulator-5554", Name: "Pixel_9", Platform: "android", Booted: true}
	var emulator strings.Builder
	if err := writeDeviceLease(&emulator, sessionDeviceDTO{Lease: lease}, false, true); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(emulator.String(), "own phone") {
		t.Fatalf("emulator lease called a phone:\n%s", emulator.String())
	}
}

// A daemon from before it could make devices ignores own and model, and would
// open any free device.
func TestDeviceOpen_OwnNeedsADaemonThatMakesDevices(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, `{"available":true,"enabled":true,"state":"ready","platforms":[{"platform":"ios","available":true},{"platform":"android","available":false,"reason":"no SDK"}]}`)
	writeRunFileFor(t, cfg, srv)
	for _, tt := range []struct {
		args []string
		want string
	}{
		{[]string{"--own"}, "Update Orchestrator"},
		{[]string{"--model", "iPhone Duo"}, "Update Orchestrator"},
		{[]string{"--own", "--platform", "ios"}, "Update Orchestrator"},
		// It would answer with a connected phone the session holds.
		{[]string{"--own", "--platform", "android"}, "android: no SDK"},
	} {
		if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"device", "open"}, tt.args...)...); err == nil || !strings.Contains(err.Error(), tt.want) {
			t.Errorf("%v = %v, want %q", tt.args, err, tt.want)
		}
	}
	if slices.ContainsFunc(capture.requests, func(r string) bool { return strings.HasPrefix(r, "POST") }) {
		t.Fatalf("requests = %q", capture.requests)
	}
}

func TestDeviceOpen_ModelIsCheckedOnItsOwnPlatform(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, `{"platforms":[{"platform":"ios","available":true,"canCreate":true},{"platform":"android","available":false,"phones":true,"reason":"no emulator"}]}`)
	writeRunFileFor(t, cfg, srv)
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "device", "open", "--model", "Pixel 9"); err == nil || !strings.Contains(err.Error(), "android: no emulator") {
		t.Fatalf("err = %v", err)
	}
	if slices.ContainsFunc(capture.requests, func(r string) bool { return strings.HasPrefix(r, "POST") }) {
		t.Fatalf("requests = %q", capture.requests)
	}
}

func TestDeviceOpen_OwnOutsideASessionIsAUsageError(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	setConfigEnv(t)
	var usage usageError
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return false }}, "device", "open", "--own"); !errors.As(err, &usage) {
		t.Fatalf("err = %v, want a usage error", err)
	}
}

func TestDeviceOpen_AsksForADeviceOfItsOwn(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, `{"platforms":[{"platform":"ios","available":true,"canCreate":true}],`+strings.TrimPrefix(leaseJSON, "{"))
	writeRunFileFor(t, cfg, srv)
	for want, args := range map[string][]string{
		`{"own":true}`:           {"--own"},
		`{"model":"iPhone Duo"}`: {"--model", "iPhone Duo"},
	} {
		if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"device", "open"}, args...)...); err != nil {
			t.Fatalf("%v: %v\nstderr=%s", args, err, errOut)
		}
		if capture.body != want {
			t.Errorf("%v sent %s, want %s", args, capture.body, want)
		}
	}
	sent := len(capture.requests)
	for _, args := range [][]string{{"--own"}, {"--model", "iPhone Duo"}} {
		if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"device", "open", "--device", "A"}, args...)...); err == nil {
			t.Errorf("--device with %v was accepted", args)
		}
	}
	if len(capture.requests) != sent {
		t.Error("a refused command reached the daemon")
	}
}

const testFingerprint = "f479f549630000000000000000000000000000aa"

// expoApp makes a monorepo whose app is in apps/phone and whose packages sit at
// the root, and returns the app's folder.
func expoApp(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	app := filepath.Join(root, "apps", "phone")
	for path, body := range map[string]string{
		filepath.Join(root, "package.json"):                                          `{"name":"monorepo"}`,
		filepath.Join(root, "node_modules", "@expo", "fingerprint", "bin", "cli.js"): "",
		filepath.Join(app, "package.json"):                                           `{"dependencies":{"expo":"58"}}`,
		filepath.Join(app, "ios", "build", "App.app", "App"):                         "x",
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return app
}

func fingerprintDeps(ran *[]string, fail error) Deps {
	return Deps{
		ProcessAlive: func(int) bool { return true },
		CommandOutputInDir: func(_ context.Context, dir, name string, args ...string) ([]byte, error) {
			*ran = append(*ran, dir+"$ "+name+" "+strings.Join(args, " "))
			if name == "xcodebuild" {
				return []byte("Xcode 27.3\nBuild version 27C47\n"), nil
			}
			return []byte("(node:1) Warning: old\n{ config loaded }\n" + `{"sources":[{"hash":"aa"}],"hash":"` + testFingerprint + `"}` + "\ndone\n"), fail
		},
	}
}

func withBuild(build string) string {
	return strings.TrimSuffix(leaseJSON, "}") + `,"build":` + build + `}`
}

func TestDeviceInstall_WithoutAPathInstallsTheSavedBuild(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, withBuild(`{"reused":true,"shared":false,"savedAt":"2026-12-22T10:00:00Z"}`))
	writeRunFileFor(t, cfg, srv)
	app := expoApp(t)
	t.Chdir(filepath.Join(app, "ios"))

	var ran []string
	deps := fingerprintDeps(&ran, nil)
	deps.Now = func() time.Time { return time.Date(2026, 12, 24, 11, 0, 0, 0, time.UTC) }
	out, _, err := executeCLI(t, deps, "device", "install")
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"fingerprint":"` + testFingerprint + `","toolchain":"27C47"}`; capture.body != want {
		t.Fatalf("body = %s, want %s", capture.body, want)
	}
	tool := filepath.Join(filepath.Dir(filepath.Dir(app)), "node_modules", "@expo", "fingerprint", "bin", "cli.js")
	if !slices.Contains(ran, app+"$ node "+tool+" fingerprint:generate --platform ios") {
		t.Fatalf("ran %q", ran)
	}
	if out != "Installed the saved build from 2 days ago on iPhone 17 Pro. Start the dev server to load your code.\n" {
		t.Fatalf("output = %q", out)
	}
}

func TestFindExpoApp_InAPnpmProject(t *testing.T) {
	app, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store := filepath.Join(app, "node_modules", ".pnpm", "expo@58.1.3", "node_modules")
	want := filepath.Join(store, "@expo", "fingerprint", "bin", "cli.js")
	for path, body := range map[string]string{
		filepath.Join(app, "package.json"):           `{"dependencies":{"expo":"58"}}`,
		filepath.Join(store, "expo", "package.json"): "{}",
		want: "",
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(store, "expo"), filepath.Join(app, "node_modules", "expo")); err != nil {
		t.Skip("links are not available:", err)
	}
	if dir, tool := findExpoApp(app); dir != app || tool != want {
		t.Fatalf("found %q, %q, want %q, %q", dir, tool, app, want)
	}
}

func TestDeviceInstall_WithoutAPathNeedsAnExpoApp(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, leaseJSON)
	writeRunFileFor(t, cfg, srv)
	t.Chdir(t.TempDir())
	var ran []string
	_, _, err := executeCLI(t, fingerprintDeps(&ran, nil), "device", "install")
	if err == nil || !strings.Contains(err.Error(), "app's folder") || strings.Contains(capture.path, "install") {
		t.Fatalf("err = %v after %s", err, capture.path)
	}
	fresh := t.TempDir()
	if err := os.WriteFile(filepath.Join(fresh, "package.json"), []byte(`{"dependencies":{"expo":"58"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(fresh)
	_, _, err = executeCLI(t, fingerprintDeps(&ran, nil), "device", "install")
	if err == nil || !strings.Contains(err.Error(), "Install the project's dependencies") || strings.Contains(capture.path, "install") {
		t.Fatalf("before the dependencies are installed: err = %v after %s", err, capture.path)
	}
	t.Chdir(expoApp(t))
	_, _, err = executeCLI(t, fingerprintDeps(&ran, errors.New("exit status 1")), "device", "install")
	if err == nil || strings.Contains(capture.path, "install") {
		t.Fatalf("err = %v after %s, want the failed fingerprint", err, capture.path)
	}
}

func TestDeviceInstall_SaysWhetherTheBuildWasSaved(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := deviceServer(t, http.StatusOK, withBuild(`{"reused":false,"shared":false,"notShared":"it is a test app"}`))
	writeRunFileFor(t, cfg, srv)
	app := filepath.Join(expoApp(t), "ios", "build", "App.app")
	t.Chdir(t.TempDir())

	var ran []string
	out, _, err := executeCLI(t, fingerprintDeps(&ran, nil), "device", "install", app)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(capture.body, `"fingerprint":"`+testFingerprint+`"`) || !strings.Contains(out, "Not saved for other sessions: it is a test app.") {
		t.Fatalf("body = %s, output = %q", capture.body, out)
	}

	ran = nil
	if _, _, err := executeCLI(t, fingerprintDeps(&ran, nil), "device", "install", app, "--private"); err != nil {
		t.Fatal(err)
	}
	if len(ran) != 0 || !strings.Contains(capture.body, `"private":true`) {
		t.Fatalf("ran %q, body = %s", ran, capture.body)
	}

	out, _, err = executeCLI(t, fingerprintDeps(&ran, errors.New("exit status 1")), "device", "install", app)
	if err != nil || strings.Contains(capture.body, "fingerprint") || !strings.Contains(out, "Not saved for other sessions") {
		t.Fatalf("a failed fingerprint = %v, body = %s, output = %q; want the app installed anyway", err, capture.body, out)
	}
}

func TestDeviceLaunch_PointsTheAppAtItsDevServer(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	alive := Deps{ProcessAlive: func(int) bool { return true }}
	launch := func(reply string) (string, string, error) {
		srv, capture := deviceServer(t, http.StatusOK, reply)
		writeRunFileFor(t, cfg, srv)
		out, _, err := executeCLI(t, alive, "device", "launch", "com.example", "--dev-server", "8090")
		return out, capture.body, err
	}
	with := func(server string) string { return strings.TrimSuffix(leaseJSON, "}") + `,"devServer":` + server + `}` }
	out, body, err := launch(with(`{"port":8090,"answering":true}`))
	if err != nil || body != `{"appId":"com.example","devServerPort":8090}` || strings.Contains(out, "Nothing answers") {
		t.Fatalf("launch = %q, %v, body %s", out, err, body)
	}
	if out, _, err = launch(with(`{"port":8090,"answering":false}`)); err != nil || !strings.Contains(out, "Nothing answers on port 8090") {
		t.Fatalf("launch with no server = %q, %v", out, err)
	}
	if _, _, err = launch(leaseJSON); err == nil || !strings.Contains(err.Error(), "Update Orchestrator") {
		t.Fatalf("a daemon that ignored the port = %v, want an error", err)
	}
	var usage usageError
	if _, _, err := executeCLI(t, alive, "device", "launch", "com.example", "--dev-server", "0"); !errors.As(err, &usage) {
		t.Fatalf("port 0 = %v, want a usage error", err)
	}
}

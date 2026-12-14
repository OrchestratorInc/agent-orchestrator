package local

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A phone plugged in over USB is listed as a running, physical device; one
// adb sees but cannot use yet is listed with why, so a picker can say what to
// do on it. A connected iPhone is left out: the hub cannot stream one.
func TestListIncludesConnectedAndroidPhones(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"simulators":[{"id":"IPHONE-UDID","name":"Demo iPhone","platform":"ios","booted":true,"physical":true}],`+
			`"emulators":[{"id":"emulator-5554","name":"Pixel_9","platform":"android","booted":true},`+
			`{"id":"69101XEA33V537","name":"Google Pixel 10a","version":"Android 17.0","platform":"android","booted":true,"physical":true}]}`)
	}))
	t.Cleanup(hub.Close)
	p := New(Config{DataDir: t.TempDir()})
	p.hub = &hubProcess{origin: hub.URL, token: "tok", done: make(chan struct{})}
	p.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch {
		case len(args) > 0 && args[0] == "simctl":
			return []byte(`{"devices":{}}`), nil
		case len(args) > 0 && args[0] == "-list-avds":
			return nil, nil
		case len(args) == 2 && args[0] == "devices" && args[1] == "-l":
			return []byte("List of devices attached\n" +
				"emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 transport_id:1\n" +
				"69101XEA33V537         device usb:1-1 product:tegu model:Pixel_10a device:tegu transport_id:2\n" +
				"R5CT1234ABC            unauthorized usb:1-2 transport_id:3\n" +
				"adb-ZY22ABCD-x._adb-tls-connect._tcp offline product:lynx model:Pixel_7a transport_id:4\n" +
				"0123456789             recovery usb:1-3 transport_id:5\n" +
				"0123ABCDEF             no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html] usb:1-4 transport_id:6\n"), nil
		case len(args) > 0 && args[0] == "devices":
			return []byte("List of devices attached\nemulator-5554\tdevice\n"), nil
		}
		return nil, errors.New("unexpected")
	}
	all, err := p.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]ports.DeviceInfo{}
	for _, d := range all {
		byID[d.ID] = d
	}
	if _, ok := byID["IPHONE-UDID"]; ok {
		t.Fatalf("listed the connected iPhone: %+v", all)
	}
	if d := byID["emulator-5554"]; d.Physical {
		t.Fatalf("emulator listed as physical: %+v", d)
	}
	if d := byID["69101XEA33V537"]; !d.Physical || !d.Booted || d.Problem != "" || d.Name != "Google Pixel 10a" {
		t.Fatalf("USB phone = %+v, want a ready physical device", d)
	}
	if d := byID["R5CT1234ABC"]; !d.Physical || d.Booted || d.Problem != ports.DeviceProblemUnauthorized || d.Name != "Android phone" {
		t.Fatalf("unauthorized phone = %+v, want listed with its problem", d)
	}
	if d := byID["adb-ZY22ABCD-x._adb-tls-connect._tcp"]; !d.Physical || d.Problem != ports.DeviceProblemOffline || d.Name != "Pixel 7a" {
		t.Fatalf("offline phone = %+v, want listed with its problem and model", d)
	}
	if d := byID["0123ABCDEF"]; !d.Physical || d.Booted || d.Problem != ports.DeviceProblemNoPermission {
		t.Fatalf("Linux phone without a udev rule = %+v, want listed with its problem", d)
	}
	if _, ok := byID["0123456789"]; ok || len(all) != 5 {
		t.Fatalf("list = %+v, want the emulator and four phones, not one in recovery", all)
	}
}

// adb failing leaves phones that are not ready yet out of the list: Android
// counts as failed to list, so nothing reads a missing phone as gone. A
// machine without adb just has no phones.
func TestListSaysWhenAdbCannotListPhones(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"simulators":[],"emulators":[{"id":"69101XEA33V537","name":"Google Pixel 10a","platform":"android","booted":true,"physical":true}]}`)
	}))
	t.Cleanup(hub.Close)
	for name, adbErr := range map[string]error{"adb failing": errors.New("adb: daemon not running"), "no adb": &exec.Error{Name: "adb", Err: exec.ErrNotFound}} {
		p := New(Config{DataDir: t.TempDir()})
		p.hub = &hubProcess{origin: hub.URL, token: "tok", done: make(chan struct{})}
		p.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
			switch {
			case len(args) > 0 && args[0] == "simctl":
				return []byte(`{"devices":{}}`), nil
			case len(args) > 0 && args[0] == "devices":
				return nil, adbErr
			}
			return nil, nil
		}
		all, err := p.List(context.Background())
		if err != nil || len(all) != 1 {
			t.Fatalf("%s: List = %+v, %v; want the ready phone", name, all, err)
		}
		_, err = p.ListPlatform(context.Background(), ports.DevicePlatformAndroid)
		if failed := err != nil; failed != (name == "adb failing") {
			t.Errorf("%s: ListPlatform(android) err = %v", name, err)
		}
	}
}

// A connected phone is never powered off through the hub.
func TestShutdownRefusesAConnectedPhone(t *testing.T) {
	called := false
	hub := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	t.Cleanup(hub.Close)
	p := New(Config{DataDir: t.TempDir()})
	p.hub = &hubProcess{origin: hub.URL, token: "tok", done: make(chan struct{})}
	err := p.Shutdown(context.Background(), ports.DeviceInfo{ID: "69101XEA33V537", Platform: ports.DevicePlatformAndroid, Physical: true})
	if err == nil || called {
		t.Fatalf("Shutdown = %v (hub called %v), want refused without asking the hub", err, called)
	}
}

// A wedged adb server must not hold up the listing: adb gets a few seconds,
// then Android counts as failed to list while iOS still lists.
func TestListGivesUpOnAHungAdb(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"simulators":[{"id":"SIM","name":"iPhone 17","platform":"ios","booted":true}],"emulators":[]}`)
	}))
	t.Cleanup(hub.Close)
	p := New(Config{DataDir: t.TempDir()})
	p.hub = &hubProcess{origin: hub.URL, token: "tok", done: make(chan struct{})}
	p.adbListTimeout = 50 * time.Millisecond
	p.run = func(ctx context.Context, _ string, args ...string) ([]byte, error) {
		switch {
		case len(args) > 0 && args[0] == "simctl":
			return []byte(`{"devices":{}}`), nil
		case len(args) == 2 && args[0] == "devices" && args[1] == "-l":
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return nil, nil
	}
	start := time.Now()
	all, failed, err := p.ListReport(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("listing waited %s on adb", time.Since(start))
	}
	if !strings.Contains(failed[ports.DevicePlatformAndroid], "did not answer") || failed[ports.DevicePlatformIOS] != "" {
		t.Fatalf("failed = %v, want Android failed for the hung adb", failed)
	}
	if len(all) != 1 || all[0].ID != "SIM" {
		t.Fatalf("list = %+v, want the simulator", all)
	}
}

// Without the emulator tools the hub cannot list Android at all (avdmanager
// first), but phones need only adb: a ready one is listed from adb, and the
// hub's expected failure does not make every phone read as unseen.
func TestListHasReadyPhonesWithoutTheEmulatorTools(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"simulators":[],"emulators":[],"errors":["[android-utils] Failed to run `+"`avdmanager list avd`"+`: ENOENT"]}`)
	}))
	t.Cleanup(hub.Close)
	p := New(Config{DataDir: t.TempDir()})
	p.hub = &hubProcess{origin: hub.URL, token: "tok", done: make(chan struct{})}
	p.emulatorsMissing = func() bool { return true }
	p.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch {
		case len(args) > 0 && args[0] == "simctl":
			return []byte(`{"devices":{}}`), nil
		case len(args) == 2 && args[0] == "devices" && args[1] == "-l":
			return []byte("List of devices attached\n69101XEA33V537         device usb:1-1 product:tegu model:Pixel_10a device:tegu transport_id:2\n"), nil
		}
		return nil, nil
	}
	phones, err := p.ListPlatform(context.Background(), ports.DevicePlatformAndroid)
	if err != nil {
		t.Fatalf("Android listing failed: %v", err)
	}
	if len(phones) != 1 || !phones[0].Physical || !phones[0].Booted || phones[0].Problem != "" || phones[0].Name != "Pixel 10a" {
		t.Fatalf("phones = %+v, want the ready Pixel", phones)
	}

	// With the emulator tools there, the same hub failure is a real one.
	p.emulatorsMissing = func() bool { return false }
	if _, err := p.ListPlatform(context.Background(), ports.DevicePlatformAndroid); err == nil {
		t.Fatal("a failed Android listing read as clean")
	}
}

package local

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
				"0123456789             recovery usb:1-3 transport_id:5\n"), nil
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
	if _, ok := byID["0123456789"]; ok || len(all) != 4 {
		t.Fatalf("list = %+v, want the emulator and three phones, not one in recovery", all)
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

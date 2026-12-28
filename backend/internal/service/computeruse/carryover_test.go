package computeruse

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestAllowRemoteMigratesToCarryOver(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, remoteFileName)
	if err := os.WriteFile(path, []byte(`{"allowRemote":true,"callerId":"c1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s := New(&fakeDriver{daemonUp: true}, dir)
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	if _, err := s.RemoteSettings(context.Background()); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"carryOver": true`) || strings.Contains(string(data), "allowRemote") || !strings.Contains(string(data), `"callerId": "c1"`) {
		t.Fatalf("file = %s", data)
	}
}

func carryOverService(t *testing.T) *Service {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, remoteFileName), []byte(`{"allowRemote":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s := New(&fakeDriver{daemonUp: true}, dir)
	s.SetEnabled(func(context.Context) bool { return true })
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	return s
}

func TestCarryOverAddsOnRowForFirstCaller(t *testing.T) {
	s := carryOverService(t)
	if _, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", "h-air"); err != nil {
		t.Fatalf("RemoteAgentTools() error = %v", err)
	}
	settings, err := s.RemoteSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []RemoteDevice{{DeviceID: "dev-air", Name: "MacBook Air", HostID: "h-air", On: true}}
	if !reflect.DeepEqual(settings.Devices, want) {
		t.Fatalf("Devices = %+v", settings.Devices)
	}
}

func TestNoCarryOverRefusesAndAddsNoRow(t *testing.T) {
	s := newTestService(t, &fakeDriver{daemonUp: true}, "darwin")
	_, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", "h-air")
	wantCode(t, err, "COMPUTER_USE_REMOTE_OFF")
	_, err = s.ServeRemoteCall(context.Background(), RemoteCallRequest{Tool: "list_windows", Caller: "dev-air", CallerName: "MacBook Air"})
	wantCode(t, err, "COMPUTER_USE_REMOTE_OFF")
	settings, err := s.RemoteSettings(context.Background())
	if err != nil || len(settings.Devices) != 0 {
		t.Fatalf("Devices = %+v, %v", settings.Devices, err)
	}
}

func TestRowOffStaysOff(t *testing.T) {
	s := carryOverService(t)
	if _, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetRemoteDevice(context.Background(), "dev-air", false); err != nil {
		t.Fatal(err)
	}
	_, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", "")
	wantCode(t, err, "COMPUTER_USE_REMOTE_OFF")
	settings, _ := s.RemoteSettings(context.Background())
	if len(settings.Devices) != 1 || settings.Devices[0].On {
		t.Fatalf("Devices = %+v", settings.Devices)
	}
}

func TestSetRemoteDevice(t *testing.T) {
	s := carryOverService(t)
	_, err := s.SetRemoteDevice(context.Background(), "dev-unknown", true)
	wantCode(t, err, "COMPUTER_USE_REMOTE_DEVICE_NOT_FOUND")
	if _, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", ""); err != nil {
		t.Fatal(err)
	}
	settings, err := s.SetRemoteDevice(context.Background(), "dev-air", false)
	if err != nil || len(settings.Devices) != 1 || settings.Devices[0].On {
		t.Fatalf("off: %+v, %v", settings.Devices, err)
	}
	settings, err = s.SetRemoteDevice(context.Background(), "dev-air", true)
	if err != nil || !settings.Devices[0].On {
		t.Fatalf("on: %+v, %v", settings.Devices, err)
	}
}

func TestCarryOverRowLearnsHostIDLater(t *testing.T) {
	s := carryOverService(t)
	if _, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", ""); err != nil {
		t.Fatalf("first RemoteAgentTools() error = %v", err)
	}
	if _, err := s.RemoteAgentTools(context.Background(), "dev-air", "MacBook Air", "h-air"); err != nil {
		t.Fatalf("second RemoteAgentTools() error = %v", err)
	}
	settings, err := s.RemoteSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(settings.Devices) != 1 || settings.Devices[0].HostID != "h-air" {
		t.Fatalf("Devices = %+v, want the host ID filled in", settings.Devices)
	}
}

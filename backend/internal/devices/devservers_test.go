package devices

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type devServerProvider struct {
	*fakeProvider
	onSet    func()
	onLaunch func()
	onClear  func()
	setErr   error
	clearErr error
}

func (p *devServerProvider) note(event string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.events = append(p.events, event)
}

func (p *devServerProvider) SetDevServer(_ context.Context, d ports.DeviceInfo, app string, port int) error {
	p.note(fmt.Sprintf("set:%s:%s:%d", d.ID, app, port))
	if p.onSet != nil {
		p.onSet()
	}
	return p.setErr
}

func (p *devServerProvider) ClearDevServer(_ context.Context, d ports.DeviceInfo, app string, port int) error {
	p.note(fmt.Sprintf("clear:%s:%s:%d", d.ID, app, port))
	if p.onClear != nil {
		p.onClear()
	}
	return p.clearErr
}

func (p *devServerProvider) Launch(_ context.Context, d ports.DeviceInfo, app string) error {
	p.note("launch:" + d.ID + ":" + app)
	if p.onLaunch != nil {
		p.onLaunch()
	}
	return nil
}

func (p *devServerProvider) take() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	events := slices.DeleteFunc(p.events, func(e string) bool { return e == "boot:A" || e == "shutdown:A" })
	p.events = nil
	return events
}

func oneIPhone() *devServerProvider {
	return &devServerProvider{fakeProvider: &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}},
		devices:   []ports.DeviceInfo{{ID: "A", Name: "iPhone A", Platform: ports.DevicePlatformIOS}},
	}}
}

func devServerService(t *testing.T, p *devServerProvider, dir string, ended map[domain.SessionID]bool) *Service {
	t.Helper()
	answers := devServerAnswers
	t.Cleanup(func() { devServerAnswers = answers })
	devServerAnswers = func(context.Context, int) bool { return true }
	svc := newAvailable(Config{DataDir: dir, Provider: p, MemoryBudget: 3 * iosDeviceMemory, Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
		return SessionInfo{Terminated: ended[id]}, nil
	}})
	t.Cleanup(func() { _ = svc.Shutdown() })
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return svc
}

func openAndLaunch(t *testing.T, svc *Service, id domain.SessionID, port int) Launched {
	t.Helper()
	if _, err := svc.Open(context.Background(), id, OpenRequest{}); err != nil {
		t.Fatal(err)
	}
	out, err := svc.Launch(context.Background(), id, "", LaunchRequest{AppID: "com.example", DevServerPort: port})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func wantEvents(t *testing.T, p *devServerProvider, want ...string) {
	t.Helper()
	if got := p.take(); !slices.Equal(got, want) {
		t.Fatalf("events = %v, want %v", got, want)
	}
}

func TestLaunchPointsTheAppAtItsDevServerEveryTime(t *testing.T) {
	p := oneIPhone()
	svc := devServerService(t, p, t.TempDir(), nil)
	if out := openAndLaunch(t, svc, "s-1", 8090); out.DevServerSilent {
		t.Fatal("reported a dev server that answers as silent")
	}
	wantEvents(t, p, "set:A:com.example:8090", "launch:A:com.example")
	openAndLaunch(t, svc, "s-1", 8090)
	wantEvents(t, p, "set:A:com.example:8090", "launch:A:com.example")
	openAndLaunch(t, svc, "s-1", 8091)
	wantEvents(t, p, "clear:A:com.example:8090", "set:A:com.example:8091", "launch:A:com.example")
	openAndLaunch(t, svc, "s-1", 0)
	wantEvents(t, p, "launch:A:com.example")

	devServerAnswers = func(context.Context, int) bool { return false }
	if out := openAndLaunch(t, svc, "s-1", 8091); !out.DevServerSilent {
		t.Fatal("did not say that nothing answers on the port")
	}
	if _, err := svc.Launch(context.Background(), "s-1", "", LaunchRequest{AppID: "com.example", DevServerPort: 70000}); apiCode(err) != "DEV_SERVER_PORT_INVALID" {
		t.Fatalf("err = %v, want DEV_SERVER_PORT_INVALID", err)
	}
}

func TestADeviceGivenBackForgetsTheDevServer(t *testing.T) {
	ctx := context.Background()
	t.Run("closed", func(t *testing.T) {
		p := oneIPhone()
		svc := devServerService(t, p, t.TempDir(), nil)
		openAndLaunch(t, svc, "s-1", 8090)
		p.take()
		if err := svc.Close(ctx, "s-1", "", true); err != nil {
			t.Fatal(err)
		}
		wantEvents(t, p, "clear:A:com.example:8090")
		if _, err := svc.Open(ctx, "s-2", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		wantEvents(t, p)
	})
	t.Run("session ended, after a daemon restart", func(t *testing.T) {
		p, dir, ended := oneIPhone(), t.TempDir(), map[domain.SessionID]bool{}
		openAndLaunch(t, devServerService(t, p, dir, ended), "s-1", 8090)
		p.take()
		ended["s-1"] = true
		if _, err := devServerService(t, p, dir, ended).Open(ctx, "s-2", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		wantEvents(t, p, "clear:A:com.example:8090")
	})
	t.Run("off when given back", func(t *testing.T) {
		p := oneIPhone()
		svc := devServerService(t, p, t.TempDir(), nil)
		openAndLaunch(t, svc, "s-1", 8090)
		_ = p.Shutdown(ctx, p.devices[0])
		svc.mu.Lock()
		svc.dropListLocked()
		svc.mu.Unlock()
		p.take()
		if err := svc.Close(ctx, "s-1", "", false); err != nil {
			t.Fatal(err)
		}
		wantEvents(t, p)
		if _, err := svc.Open(ctx, "s-2", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		wantEvents(t, p, "clear:A:com.example:8090")
	})
	t.Run("clearing failed", func(t *testing.T) {
		p := oneIPhone()
		svc := devServerService(t, p, t.TempDir(), nil)
		openAndLaunch(t, svc, "s-1", 8090)
		p.take()
		p.clearErr = errors.New("simulator is busy")
		if err := svc.Close(ctx, "s-1", "", false); err != nil {
			t.Fatal(err)
		}
		p.clearErr = nil
		if _, err := svc.Open(ctx, "s-2", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		wantEvents(t, p, "clear:A:com.example:8090", "clear:A:com.example:8090")
	})
	t.Run("while the address is being set", func(t *testing.T) {
		for _, setErr := range []error{nil, errors.New("the port is forwarded, the app's settings are not")} {
			p := oneIPhone()
			p.setErr = setErr
			svc := devServerService(t, p, t.TempDir(), nil)
			if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
				t.Fatal(err)
			}
			p.take()
			p.onSet = func() {
				if _, err := svc.Launch(ctx, "s-1", "", LaunchRequest{AppID: "com.other", DevServerPort: 8091}); apiCode(err) != "DEVICE_DEV_SERVER_BUSY" {
					t.Errorf("a second launch = %v, want it to wait", err)
				}
				if err := svc.Close(ctx, "s-1", "", false); err != nil {
					t.Error(err)
				}
				if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); apiCode(err) != codeDeviceInUse {
					t.Errorf("another session's open = %v, want it to wait", err)
				}
				p.take()
			}
			if _, err := svc.Launch(ctx, "s-1", "", LaunchRequest{AppID: "com.example", DevServerPort: 8090}); apiCode(err) != "NO_DEVICE_LEASE" {
				t.Fatalf("err = %v, want NO_DEVICE_LEASE", err)
			}
			wantEvents(t, p, "clear:A:com.example:8090")
		}
	})
	t.Run("while the app starts", func(t *testing.T) {
		p := oneIPhone()
		svc := devServerService(t, p, t.TempDir(), nil)
		if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		released := func() {
			if err := svc.Close(ctx, "s-1", "", false); err != nil {
				t.Error(err)
			}
			if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); apiCode(err) != codeDeviceInUse {
				t.Errorf("another session's open = %v, want it to wait", err)
			}
			p.take()
		}
		p.onLaunch = released
		if _, err := svc.Launch(ctx, "s-1", "", LaunchRequest{AppID: "com.example", DevServerPort: 8090}); apiCode(err) != "NO_DEVICE_LEASE" {
			t.Fatalf("err = %v, want NO_DEVICE_LEASE", err)
		}
		wantEvents(t, p, "clear:A:com.example:8090")
	})
	t.Run("its record cannot be saved", func(t *testing.T) {
		p, dir := oneIPhone(), t.TempDir()
		svc := devServerService(t, p, dir, nil)
		if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		p.take()
		if err := os.MkdirAll(filepath.Join(devServersPath(dir), "in the way"), 0o750); err != nil {
			t.Fatal(err)
		}
		launch := func() error {
			_, err := svc.Launch(ctx, "s-1", "", LaunchRequest{AppID: "com.example", DevServerPort: 8090})
			return err
		}
		for range 2 {
			if err := launch(); apiCode(err) != "DEVICE_DEV_SERVER_FAILED" {
				t.Fatalf("err = %v, want DEVICE_DEV_SERVER_FAILED", err)
			}
		}
		wantEvents(t, p)
		if err := os.RemoveAll(devServersPath(dir)); err != nil {
			t.Fatal(err)
		}
		if err := launch(); err != nil || len(loadDevServers(dir)) != 1 {
			t.Fatalf("launch = %v, saved %v", err, loadDevServers(dir))
		}
	})
	t.Run("its record cannot be saved until clearing has failed", func(t *testing.T) {
		p, dir := oneIPhone(), t.TempDir()
		svc := devServerService(t, p, dir, nil)
		if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
			t.Fatal(err)
		}
		p.onSet = func() {
			if err := svc.Close(ctx, "s-1", "", false); err != nil {
				t.Error(err)
			}
			if err := errors.Join(os.RemoveAll(devServersPath(dir)), os.MkdirAll(filepath.Join(devServersPath(dir), "in the way"), 0o750)); err != nil {
				t.Error(err)
			}
			p.clearErr = errors.New("simulator is busy")
			p.onClear = func() {
				if err := os.RemoveAll(devServersPath(dir)); err != nil {
					t.Error(err)
				}
			}
		}
		if _, err := svc.Launch(ctx, "s-1", "", LaunchRequest{AppID: "com.example", DevServerPort: 8090}); apiCode(err) != "NO_DEVICE_LEASE" {
			t.Fatalf("err = %v, want NO_DEVICE_LEASE", err)
		}
		if saved := loadDevServers(dir); len(saved) != 1 {
			t.Fatalf("saved %v, want the address that is still set", saved)
		}
	})
	t.Run("before the address is set", func(t *testing.T) {
		p := oneIPhone()
		svc := devServerService(t, p, t.TempDir(), nil)
		stale, err := svc.Open(ctx, "s-1", OpenRequest{})
		if err != nil {
			t.Fatal(err)
		}
		if err := svc.Close(ctx, "s-1", "", false); err != nil {
			t.Fatal(err)
		}
		openAndLaunch(t, svc, "s-2", 8092)
		p.take()
		if _, err := svc.launchOnDevServer(ctx, stale, LaunchRequest{AppID: "com.example", DevServerPort: 8090}); apiCode(err) != "NO_DEVICE_LEASE" {
			t.Fatalf("err = %v, want NO_DEVICE_LEASE", err)
		}
		wantEvents(t, p)
	})
}

func TestDevServerAnswers(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if !devServerAnswers(ctx, port) {
		t.Fatal("a listening port reads as silent")
	}
	_ = listener.Close()
	if devServerAnswers(ctx, port) {
		t.Fatal("a closed port reads as answering")
	}
}

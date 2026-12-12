package devices

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// dualFleet is a machine with simulators and emulators.
func dualFleet() *fakeProvider {
	return &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}, {Platform: ports.DevicePlatformAndroid, Available: true}},
		devices: []ports.DeviceInfo{
			{ID: "A", Name: "iPhone A", Platform: ports.DevicePlatformIOS},
			{ID: "C", Name: "iPhone C", Platform: ports.DevicePlatformIOS},
			{ID: "pixel", Name: "pixel", Platform: ports.DevicePlatformAndroid},
			{ID: "tablet", Name: "tablet", Platform: ports.DevicePlatformAndroid},
		},
	}
}

func dualService(t *testing.T, p *fakeProvider, budget int64) (*Service, *testClock) {
	t.Helper()
	return budgetService(t, p, budget)
}

func leaseIDs(ls []Lease) []string {
	out := make([]string, 0, len(ls))
	for _, l := range ls {
		out = append(out, string(l.Device.Platform)+"="+l.Device.ID)
	}
	slices.Sort(out)
	return out
}

// Opening the other platform adds a second device to the session; reopening
// either returns that one, and naming no platform with two held is refused.
func TestASessionHoldsOneDevicePerPlatform(t *testing.T) {
	p := dualFleet()
	svc, _ := dualService(t, p, 4*androidDeviceMemory)
	ctx := context.Background()
	ios := openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	android := openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if ios.Device.Platform != ports.DevicePlatformIOS || android.Device.Platform != ports.DevicePlatformAndroid {
		t.Fatalf("opened %+v and %+v, want one of each platform", ios.Device, android.Device)
	}
	if got := leaseIDs(svc.Leases("s-1")); !slices.Equal(got, []string{"android=" + android.Device.ID, "ios=" + ios.Device.ID}) {
		t.Fatalf("leases = %v, want both", got)
	}
	again, err := svc.Open(ctx, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if err != nil || again.Device.ID != android.Device.ID {
		t.Fatalf("reopen android = %+v, %v, want %s", again.Device, err, android.Device.ID)
	}
	byID, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: ios.Device.ID})
	if err != nil || byID.Device.ID != ios.Device.ID {
		t.Fatalf("reopen by id = %+v, %v, want %s", byID.Device, err, ios.Device.ID)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("open with two held and none named = %v, want DEVICE_PLATFORM_REQUIRED", err)
	}
	if got := len(svc.Leases("s-1")); got != 2 {
		t.Fatalf("leases after the refused open = %d, want 2", got)
	}
}

// With one device held, a bare open still returns it (the Phase 1 contract),
// and switching to another device of the same platform replaces it.
func TestOneDeviceSessionsKeepTheirContract(t *testing.T) {
	p := dualFleet()
	svc, _ := dualService(t, p, 4*androidDeviceMemory)
	ctx := context.Background()
	first := openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	again, err := svc.Open(ctx, "s-1", OpenRequest{})
	if err != nil || again.Device.ID != first.Device.ID {
		t.Fatalf("bare reopen = %+v, %v, want A", again.Device, err)
	}
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "C"})
	if got := leaseIDs(svc.Leases("s-1")); !slices.Equal(got, []string{"ios=C"}) {
		t.Fatalf("leases after switching = %v, want only C", got)
	}
}

// Device work an agent asks for must say which device when two are held;
// viewers that predate two devices get the most recently opened one.
func TestStrictCallsNeedAPlatformAndViewersGetTheNewest(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, 4*androidDeviceMemory)
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	clock.advance(time.Second)
	android := openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})

	if _, err := svc.Install(ctx, "s-1", "", "/tmp/app.apk"); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("install without a platform = %v, want DEVICE_PLATFORM_REQUIRED", err)
	}
	if _, err := svc.Launch(ctx, "s-1", "", "com.example"); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("launch without a platform = %v, want DEVICE_PLATFORM_REQUIRED", err)
	}
	if _, err := svc.Screenshot(ctx, "s-1", ""); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("screenshot without a platform = %v, want DEVICE_PLATFORM_REQUIRED", err)
	}
	if err := svc.Close(ctx, "s-1", "", false); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("close without a platform = %v, want DEVICE_PLATFORM_REQUIRED", err)
	}
	if _, err := svc.Screenshot(ctx, "s-1", ports.DevicePlatformAndroid); err != nil {
		t.Fatalf("screenshot of android: %v", err)
	}

	viewed, ok := svc.Lease("s-1", "")
	if !ok || viewed.Device.ID != android.Device.ID {
		t.Fatalf("viewer lease = %+v (held %v), want the newest, %s", viewed.Device, ok, android.Device.ID)
	}
	if named, ok := svc.Lease("s-1", ports.DevicePlatformIOS); !ok || named.Device.Platform != ports.DevicePlatformIOS {
		t.Fatalf("named ios lease = %+v (held %v)", named.Device, ok)
	}
	stop := svc.Watch("s-1", "")
	stop()

	// A viewer from before two devices releases the one it shows, the newest.
	if err := svc.Close(AsViewer(ctx), "s-1", "", false); err != nil {
		t.Fatalf("viewer close without a platform: %v", err)
	}
	if got := leaseIDs(svc.Leases("s-1")); len(got) != 1 || !strings.HasPrefix(got[0], "ios=") {
		t.Fatalf("leases after a viewer's close = %v, want only the ios one", got)
	}
}

// The session-wide agent command runs the only device's command, and is
// rebound to name both once the session holds two, and back after a close.
func TestTheSessionCommandFollowsTheSessionsDevices(t *testing.T) {
	p := dualFleet()
	svc, _ := dualService(t, p, 4*androidDeviceMemory)
	ctx := context.Background()
	commands := func() map[ports.DevicePlatform]string {
		p.mu.Lock()
		defer p.mu.Unlock()
		return maps.Clone(p.sessionCommands["s-1"])
	}
	ios := openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if got := commands(); len(got) != 1 || got[ports.DevicePlatformIOS] != ios.AgentControl.Command {
		t.Fatalf("session command after one open = %v, want ios only", got)
	}
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if got := commands(); len(got) != 2 {
		t.Fatalf("session command after two opens = %v, want both platforms", got)
	}
	if err := svc.Close(ctx, "s-1", ports.DevicePlatformIOS, false); err != nil {
		t.Fatal(err)
	}
	if got := commands(); len(got) != 1 || got[ports.DevicePlatformAndroid] == "" {
		t.Fatalf("session command after closing ios = %v, want android only", got)
	}
	p.mu.Lock()
	revoked := slices.Clone(p.revokedSlots)
	p.mu.Unlock()
	if !slices.Equal(revoked, []string{"s-1/ios"}) {
		t.Fatalf("revoked %v, want only s-1's ios command", revoked)
	}
	if got := leaseIDs(svc.Leases("s-1")); len(got) != 1 || got[0][:8] != "android=" {
		t.Fatalf("leases after closing ios = %v, want the android one", got)
	}
}

// An ended session releases both its devices.
func TestAnEndedSessionReleasesBothDevices(t *testing.T) {
	p := dualFleet()
	// Read by the reaper while the test ends the session.
	var ended atomic.Bool
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 4 * androidDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) },
		Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
			return SessionInfo{Terminated: id == "s-1" && ended.Load()}, nil
		}})
	t.Cleanup(func() { _ = svc.Shutdown() })
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	ended.Store(true)
	svc.pruneEnded(ctx)
	if got := svc.Leases("s-1"); len(got) != 0 {
		t.Fatalf("leases after the session ended = %v, want none", leaseIDs(got))
	}
	p.mu.Lock()
	revoked := slices.Clone(p.revokedSlots)
	p.mu.Unlock()
	slices.Sort(revoked)
	if !slices.Equal(revoked, []string{"s-1/android", "s-1/ios"}) {
		t.Fatalf("revoked %v, want both of s-1's commands", revoked)
	}
}

// Opening the second device on a full machine may put the session's own
// idle device of the other platform to sleep, and the lease holds.
func TestTheSecondDeviceMayPutTheSessionsIdleFirstToSleep(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, androidDeviceMemory)
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	clock.advance(evictIdleAfter + time.Second)
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	ios, ok := svc.Lease("s-1", ports.DevicePlatformIOS)
	if !ok || !ios.Suspended {
		t.Fatalf("ios lease = %+v (held %v), want it asleep", ios, ok)
	}
	p.mu.Lock()
	asleepIOS, asleepAndroid := p.asleep["s-1/ios"], p.asleep["s-1/android"]
	p.mu.Unlock()
	if !asleepIOS || asleepAndroid {
		t.Fatalf("asleep ios=%v android=%v, want only ios", asleepIOS, asleepAndroid)
	}
}

// A device the session used moments ago is not put to sleep for its own
// second device: the open is refused for room, as for any other session's.
func TestTheSecondDeviceLeavesTheSessionsBusyFirstRunning(t *testing.T) {
	p := dualFleet()
	svc, _ := dualService(t, p, androidDeviceMemory)
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if _, err := svc.Open(context.Background(), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid}); apiCode(err) != codeNoRoom {
		t.Fatalf("second open on a full machine = %v, want %s", err, codeNoRoom)
	}
	if ios, ok := svc.Lease("s-1", ports.DevicePlatformIOS); !ok || ios.Suspended {
		t.Fatalf("ios lease = %+v (held %v), want it awake", ios, ok)
	}
}

// Each platform's device sleeps on its own idle clock.
func TestEachDeviceSleepsOnItsOwnClock(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, 4*androidDeviceMemory)
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	clock.advance(defaultIdleSuspendAfter - time.Minute)
	if _, err := svc.Screenshot(ctx, "s-1", ports.DevicePlatformAndroid); err != nil {
		t.Fatal(err)
	}
	clock.advance(2 * time.Minute)
	svc.suspendIdle(ctx)
	ios, _ := svc.Lease("s-1", ports.DevicePlatformIOS)
	android, _ := svc.Lease("s-1", ports.DevicePlatformAndroid)
	if !ios.Suspended || android.Suspended {
		t.Fatalf("suspended ios=%v android=%v, want only the unused ios", ios.Suspended, android.Suspended)
	}
}

// perPlatformControl binds a command per session and platform, as the local
// provider does since sessions could hold two devices.
type perPlatformControl struct{ *fakeProvider }

func (p perPlatformControl) AgentControl(d ports.DeviceInfo, session string) (ports.DeviceAgentControl, error) {
	if _, err := p.fakeProvider.AgentControl(d, session); err != nil {
		return ports.DeviceAgentControl{}, err
	}
	return ports.DeviceAgentControl{Command: "/leases/" + session + "/" + string(d.Platform) + "/agent-device"}, nil
}

// A lease saved by a daemon that bound one command per session moves to its
// platform's command on the next start, and the driver lets go of the old
// session name so the new one can attach.
func TestARestartMovesOldLeasesToTheirPlatformsCommand(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, 4*androidDeviceMemory)
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	_ = svc.Shutdown()
	p.mu.Lock()
	p.released = nil
	p.mu.Unlock()

	restarted := newAvailable(Config{DataDir: svc.cfg.DataDir, Provider: perPlatformControl{p}, MemoryBudget: 4 * androidDeviceMemory, Now: clock.Now,
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) { return SessionInfo{}, nil }})
	t.Cleanup(func() { _ = restarted.Shutdown() })
	if _, err := restarted.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := restarted.awaitReady(context.Background()); err != nil {
		t.Fatal(err)
	}
	held, ok := restarted.Lease("s-1", "")
	if want := "/leases/s-1/ios/agent-device"; !ok || held.AgentControl.Command != want {
		t.Fatalf("lease command after restart = %q (held %v), want %q", held.AgentControl.Command, ok, want)
	}
	p.mu.Lock()
	released := slices.Clone(p.released)
	commands := maps.Clone(p.sessionCommands["s-1"])
	p.mu.Unlock()
	if !slices.Contains(released, held.Device.ID+" keep=s-1") {
		t.Fatalf("released %v, want the driver to let go of %s for s-1", released, held.Device.ID)
	}
	if commands[ports.DevicePlatformIOS] != "/leases/s-1/ios/agent-device" {
		t.Fatalf("session command = %v, want it to run the ios command", commands)
	}
}

// A device named with its platform given is that platform's, even when a
// device of the other platform has the same name; unnamed, the name decides.
func TestANamedDeviceIsOfTheRequestedPlatform(t *testing.T) {
	svc := New(Config{DataDir: t.TempDir(), Provider: dualFleet()})
	devices := []ports.DeviceInfo{
		{ID: "UDID-D", Name: "Demo", Platform: ports.DevicePlatformIOS},
		{ID: "Demo", Name: "Demo", Platform: ports.DevicePlatformAndroid},
	}
	got, err := svc.pickLocked(devices, ports.DevicePlatformAndroid, ports.DevicePlatformAndroid, "Demo", "s-1")
	if err != nil || got.Platform != ports.DevicePlatformAndroid {
		t.Fatalf("picked %+v, %v; want the Android Demo", got, err)
	}
	if _, err := svc.pickLocked(devices[:1], ports.DevicePlatformAndroid, ports.DevicePlatformAndroid, "Demo", "s-1"); err == nil {
		t.Fatal("an Android request named the iOS Demo")
	}
	if got, err := svc.pickLocked(devices, ports.DevicePlatformAndroid, "", "UDID-D", "s-1"); err != nil || got.Platform != ports.DevicePlatformIOS {
		t.Fatalf("picked %+v, %v; want the iOS device the name picks", got, err)
	}
}

// The summary leaves an ended session's devices out without freeing them,
// which runs the driver: the reaper does that.
func TestTheSummaryLeavesEndedSessionsOutWithoutTheDriver(t *testing.T) {
	p := dualFleet()
	var ended atomic.Bool
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 4 * androidDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) },
		Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
			return SessionInfo{Terminated: id == "s-1" && ended.Load()}, nil
		}})
	t.Cleanup(func() { _ = svc.Shutdown() })
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	openOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	openOn(t, svc, p, "s-2", OpenRequest{Platform: ports.DevicePlatformAndroid})
	p.mu.Lock()
	p.released = nil
	p.mu.Unlock()
	ended.Store(true)
	got := svc.Support(context.Background())
	if len(got.Leases) != 1 || got.Leases[0].SessionID != "s-2" {
		t.Fatalf("summary leases = %+v, want only s-2's", got.Leases)
	}
	p.mu.Lock()
	released := slices.Clone(p.released)
	p.mu.Unlock()
	if len(released) != 0 {
		t.Fatalf("the summary ran the driver: released %v", released)
	}
	if len(svc.Leases("s-1")) != 1 {
		t.Fatal("the summary freed the ended session's device")
	}
}

// A name both held devices share does not say which: the platform must.
// An id, or the name with a platform, still reopens that device.
func TestANameBothHeldDevicesShareNeedsAPlatform(t *testing.T) {
	p := dualFleet()
	p.devices[0].Name, p.devices[2].Name = "Demo", "Demo" // iOS A and Android pixel
	svc, clock := dualService(t, p, 4*androidDeviceMemory)
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	clock.advance(time.Second)
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "pixel"})

	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "Demo"}); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("open by a shared name = %v, want DEVICE_PLATFORM_REQUIRED", err)
	}
	if l, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil || l.Device.Platform != ports.DevicePlatformIOS {
		t.Fatalf("open by id = %+v, %v, want the iOS device", l.Device, err)
	}
	if l, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "Demo", Platform: ports.DevicePlatformAndroid}); err != nil || l.Device.Platform != ports.DevicePlatformAndroid {
		t.Fatalf("open by name with a platform = %+v, %v, want the Android device", l.Device, err)
	}
	if got := len(svc.Leases("s-1")); got != 2 {
		t.Fatalf("leases = %d, want both still held", got)
	}
}

func TestDualNamedDeviceIgnoresUnavailableProjectPreference(t *testing.T) {
	iosOnlyWorkspace := t.TempDir()
	if err := os.Mkdir(filepath.Join(iosOnlyWorkspace, "App.xcodeproj"), 0o755); err != nil {
		t.Fatal(err)
	}
	sessions := func(context.Context, domain.SessionID) (SessionInfo, error) {
		return SessionInfo{WorkspacePath: iosOnlyWorkspace}, nil
	}
	androidOnlyProvider := func() *fakeProvider {
		return &fakeProvider{
			platforms: []ports.DevicePlatformAvailability{
				{Platform: ports.DevicePlatformIOS, Available: false, Reason: "Xcode is missing."},
				{Platform: ports.DevicePlatformAndroid, Available: true},
			},
			devices: []ports.DeviceInfo{
				{ID: "pixel", Name: "pixel", Platform: ports.DevicePlatformAndroid},
			},
		}
	}

	t.Run("unnamed_request_keeps_project_preference_rejection", func(t *testing.T) {
		p := androidOnlyProvider()
		svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 4 * androidDeviceMemory, Sessions: sessions})
		t.Cleanup(func() { _ = svc.Shutdown() })
		if _, err := svc.Setup(context.Background()); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Open(context.Background(), "s-1", OpenRequest{}); apiCode(err) != "NO_DEVICE_AVAILABLE" {
			t.Fatalf("unnamed open = %v, want NO_DEVICE_AVAILABLE", err)
		}
	})

	t.Run("named_device_with_explicit_platform_succeeds", func(t *testing.T) {
		p := androidOnlyProvider()
		svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 4 * androidDeviceMemory, Sessions: sessions})
		t.Cleanup(func() { _ = svc.Shutdown() })
		if _, err := svc.Setup(context.Background()); err != nil {
			t.Fatal(err)
		}
		got := openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "pixel", Platform: ports.DevicePlatformAndroid})
		if got.Device.ID != "pixel" || got.Device.Platform != ports.DevicePlatformAndroid {
			t.Fatalf("opened %+v, want android pixel", got.Device)
		}
	})

	t.Run("named_device_on_project_platform_succeeds", func(t *testing.T) {
		p := dualFleet()
		svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 4 * androidDeviceMemory, Sessions: sessions})
		t.Cleanup(func() { _ = svc.Shutdown() })
		if _, err := svc.Setup(context.Background()); err != nil {
			t.Fatal(err)
		}
		got := openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
		if got.Device.ID != "A" || got.Device.Platform != ports.DevicePlatformIOS {
			t.Fatalf("opened %+v, want ios A", got.Device)
		}
	})

	t.Run("named_device_on_available_other_platform_without_flag", func(t *testing.T) {
		p := androidOnlyProvider()
		svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 4 * androidDeviceMemory, Sessions: sessions})
		t.Cleanup(func() { _ = svc.Shutdown() })
		if _, err := svc.Setup(context.Background()); err != nil {
			t.Fatal(err)
		}
		got, err := svc.Open(context.Background(), "s-1", OpenRequest{DeviceID: "pixel"})
		if err != nil {
			t.Fatalf("open named android device without platform flag failed: %v (apiCode=%s)", err, apiCode(err))
		}
		if got.Device.ID != "pixel" || got.Device.Platform != ports.DevicePlatformAndroid {
			t.Fatalf("opened %+v, want android pixel", got.Device)
		}
	})
}

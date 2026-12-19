package devices

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeProvider struct {
	mu        sync.Mutex
	platforms []ports.DevicePlatformAvailability
	devices   []ports.DeviceInfo
	readyErr  error
	booted    []string
	shutdowns []string
	// bootGate, when set, holds Boot until it is closed; bootEntered, when
	// set, hears each Boot as it starts.
	bootGate    chan struct{}
	bootEntered chan string
	// boots counts boots, for each one's BootID.
	boots int
	// asleepErr, when set, can fail a SetAgentAsleep call.
	asleepErr func(session string, asleep bool) error
	// events records boots and shutdowns in order ("boot:A", "shutdown:A").
	events []string
	// listHook, when set, runs at the start of each List.
	listHook func()
	// inUse marks devices (by ID) a tool outside AO is working on.
	inUse map[string]bool
	// gateDevice, when set, limits bootGate and bootEntered to that device.
	gateDevice string
	// bootID, when set, renames a booted device (an emulator back under a new
	// serial).
	bootID func(ports.DeviceInfo) string
	// releaseGate, when set, holds a full release (no session kept) until closed.
	releaseGate chan struct{}
	// shutdownGate, when set, holds Shutdown until closed; shutdownEntered,
	// when set, is told each device a Shutdown starts on, before that gate.
	shutdownGate    chan struct{}
	shutdownEntered chan string
	installed       []string
	released        []string
	// bound records each agent command written, as session=device; revoked
	// each session whose command was turned off.
	bound   []string
	revoked []string
	// revokedSlots records each revoke as session/platform.
	revokedSlots []string
	// bootErr fails Boot for a device id; controlErr fails AgentControl;
	// shutdownErr fails Shutdown; readyGate holds EnsureReady until closed.
	bootErr     map[string]error
	controlErr  error
	shutdownErr error
	readyGate   chan struct{}
	// noted records each device NoteBooted heard, as id@bootID.
	noted []string
	// agentUsed is when each session's agent last ran its command, and asleep
	// which sessions' commands are marked asleep.
	// Keyed by session, and by session/platform for a lease of one platform.
	agentUsed map[string]time.Time
	asleep    map[string]bool
	// sessionCommands records each session's session-wide command: what it
	// dispatches to by platform.
	sessionCommands map[string]map[ports.DevicePlatform]string
	// coldBoots records each Boot of a device that was off.
	coldBoots []string
}

func (f *fakeProvider) AgentLastUsed(session string, platform ports.DevicePlatform) time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	last := f.agentUsed[session]
	if t := f.agentUsed[session+"/"+string(platform)]; t.After(last) {
		last = t
	}
	return last
}

func (f *fakeProvider) BindSessionCommand(session string, commands map[ports.DevicePlatform]string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sessionCommands == nil {
		f.sessionCommands = map[string]map[ports.DevicePlatform]string{}
	}
	f.sessionCommands[session] = commands
	return nil
}

func (f *fakeProvider) SetAgentAsleep(session string, platform ports.DevicePlatform, asleep bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.asleepErr != nil {
		if err := f.asleepErr(session, asleep); err != nil {
			return err
		}
	}
	if f.asleep == nil {
		f.asleep = map[string]bool{}
	}
	f.asleep[session] = asleep
	f.asleep[session+"/"+string(platform)] = asleep
	return nil
}

func (f *fakeProvider) DeviceInUse(_ context.Context, d ports.DeviceInfo) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.inUse[d.ID]
}

func (f *fakeProvider) NoteBooted(d ports.DeviceInfo) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.noted = append(f.noted, d.ID+"@"+d.BootID)
}

func (f *fakeProvider) removeDevice(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := f.devices[:0]
	for _, d := range f.devices {
		if d.ID != id {
			kept = append(kept, d)
		}
	}
	f.devices = kept
}

func (f *fakeProvider) RevokeControl(session string, platform ports.DevicePlatform) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revoked = append(f.revoked, session)
	f.revokedSlots = append(f.revokedSlots, session+"/"+string(platform))
	return nil
}

func (f *fakeProvider) Name() string { return "local" }
func (f *fakeProvider) Platforms(context.Context) []ports.DevicePlatformAvailability {
	return f.platforms
}
func (f *fakeProvider) EnsureReady(context.Context) error {
	if f.readyGate != nil {
		<-f.readyGate
	}
	return f.readyErr
}
func (f *fakeProvider) List(context.Context) ([]ports.DeviceInfo, error) {
	f.mu.Lock()
	hook := f.listHook
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]ports.DeviceInfo(nil), f.devices...), nil
}
func (f *fakeProvider) setBooted(id string, booted bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.devices {
		if f.devices[i].ID == id {
			f.devices[i].Booted = booted
		}
	}
}
func (f *fakeProvider) Boot(ctx context.Context, d ports.DeviceInfo) (ports.DeviceInfo, error) {
	gated := f.gateDevice == "" || f.gateDevice == d.ID
	if f.bootEntered != nil && gated {
		f.bootEntered <- d.ID
	}
	if f.bootGate != nil && gated {
		<-f.bootGate
	}
	if err := ctx.Err(); err != nil {
		return ports.DeviceInfo{}, err // as the hub's start call does
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.bootErr[d.ID]; err != nil {
		return ports.DeviceInfo{}, err
	}
	f.booted = append(f.booted, d.ID)
	f.events = append(f.events, "boot:"+d.ID)
	if !d.Booted {
		f.coldBoots = append(f.coldBoots, d.ID)
	}
	listedID := d.ID
	if f.bootID != nil {
		d.ID = f.bootID(d)
	}
	if !d.Booted {
		// A new boot, as a simulator's lastUsedAt moves on each one.
		f.boots++
		d.BootID = fmt.Sprintf("boot-%d", f.boots)
	}
	d.Booted = true
	// Listed as running from now on, as a real boot is.
	for i := range f.devices {
		if f.devices[i].ID == listedID && f.bootID == nil {
			f.devices[i].Booted = true
			f.devices[i].BootID = d.BootID
		}
	}
	return d, nil
}

// rebootOutside shuts the listed device down and starts it again behind the
// service's back (its user, in Xcode): running, on a boot AO did not start.
func (f *fakeProvider) rebootOutside(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.boots++
	for i := range f.devices {
		if f.devices[i].ID == id {
			f.devices[i].Booted = true
			f.devices[i].BootID = fmt.Sprintf("outside-%d", f.boots)
		}
	}
}
func (f *fakeProvider) Shutdown(_ context.Context, d ports.DeviceInfo) error {
	if f.shutdownEntered != nil {
		f.shutdownEntered <- d.ID
	}
	if f.shutdownGate != nil {
		<-f.shutdownGate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.shutdowns = append(f.shutdowns, d.ID)
	f.events = append(f.events, "shutdown:"+d.ID)
	if f.shutdownErr != nil {
		return f.shutdownErr
	}
	// Listed as off from now on, as a real shutdown is.
	for i := range f.devices {
		if f.devices[i].ID == d.ID || (d.Platform == ports.DevicePlatformAndroid && d.Name != "" && f.devices[i].Name == d.Name) {
			f.devices[i].Booted = false
		}
	}
	return nil
}
func (f *fakeProvider) Install(_ context.Context, _ ports.DeviceInfo, path string) error {
	f.installed = append(f.installed, path)
	return nil
}
func (f *fakeProvider) Launch(context.Context, ports.DeviceInfo, string) error { return nil }
func (f *fakeProvider) Screenshot(context.Context, ports.DeviceInfo) ([]byte, error) {
	return []byte("png"), nil
}
func (f *fakeProvider) Hub(context.Context) (ports.DeviceHubEndpoint, error) {
	return ports.DeviceHubEndpoint{Origin: "http://127.0.0.1:1", Headers: map[string]string{"Authorization": "Bearer t"}}, nil
}
func (f *fakeProvider) AgentControl(d ports.DeviceInfo, session string) (ports.DeviceAgentControl, error) {
	f.mu.Lock()
	f.bound = append(f.bound, session+"="+d.ID)
	controlErr := f.controlErr
	f.mu.Unlock()
	if controlErr != nil {
		return ports.DeviceAgentControl{}, controlErr
	}
	return ports.DeviceAgentControl{Command: "/bin/agent-device", Args: []string{"--udid", d.ID, "--session", "ao-" + session}}, nil
}
func (f *fakeProvider) ReleaseControl(_ context.Context, d ports.DeviceInfo, keep string) error {
	if keep == "" && f.releaseGate != nil {
		<-f.releaseGate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.released = append(f.released, d.ID+" keep="+keep)
	return nil
}
func (f *fakeProvider) Close() error { return nil }

// newAvailable builds a service with devices available, as with Developer mode on.
// Memory pressure reads normal unless the test says otherwise: the host's own
// would make results depend on the machine running them.
func newAvailable(cfg Config) *Service {
	if cfg.MemoryPressure == nil {
		cfg.MemoryPressure = func() MemoryPressure { return PressureNormal }
	}
	svc := New(cfg)
	svc.SetAvailable(true)
	return svc
}

func newTestService(t *testing.T, p *fakeProvider, maxLocal int) *Service {
	t.Helper()
	dir := t.TempDir()
	svc := newAvailable(Config{DataDir: dir, Provider: p, MemoryBudget: int64(maxLocal) * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) }})
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return svc
}

func iosFleet() *fakeProvider {
	return &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}, {Platform: ports.DevicePlatformAndroid, Reason: "no sdk"}},
		devices: []ports.DeviceInfo{
			{ID: "A", Name: "iPhone A", Platform: ports.DevicePlatformIOS},
			{ID: "B", Name: "iPhone B", Platform: ports.DevicePlatformIOS, Booted: true},
			{ID: "C", Name: "iPhone C", Platform: ports.DevicePlatformIOS},
		},
	}
}

func apiCode(err error) string {
	var e *apierr.Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func TestOpenPrefersBootedFreeDeviceAndKeepsOnePerSession(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)

	first, err := svc.Open(ctx, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if err != nil {
		t.Fatal(err)
	}
	if first.Device.ID != "A" || first.Provider != "local" || first.Reason == "" {
		t.Fatalf("first lease = %+v, want the shut-down device A (B is booted by someone else) from local with a reason", first)
	}
	if got := first.AgentControl.Args; len(got) == 0 || got[len(got)-1] != "ao-s-1" {
		t.Fatalf("agent control not pinned to the session: %v", got)
	}

	again, err := svc.Open(ctx, "s-1", OpenRequest{})
	if err != nil || again.Device.ID != "A" {
		t.Fatalf("reopen = %+v, %v; want the same device", again, err)
	}

	second, err := svc.Open(ctx, "s-2", OpenRequest{Platform: ports.DevicePlatformIOS})
	if err != nil {
		t.Fatal(err)
	}
	if second.Device.ID == "A" || second.Device.ID == "B" {
		t.Fatalf("second session got %s: the first session's device, or one booted by someone else", second.Device.ID)
	}

	if _, err := svc.Open(ctx, "s-3", OpenRequest{DeviceID: "A"}); apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("open leased device err = %v, want DEVICE_IN_USE", err)
	}
}

func TestOpenRespectsLocalCapacity(t *testing.T) {
	ctx := context.Background()
	svc := newTestService(t, iosFleet(), 1)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS}); err != nil {
		t.Fatal(err)
	}
	_, err := svc.Open(ctx, "s-2", OpenRequest{Platform: ports.DevicePlatformIOS})
	if apiCode(err) != "NO_DEVICE_ROOM" {
		t.Fatalf("over-capacity open err = %v, want NO_DEVICE_ROOM", err)
	}
}

func TestOpenExplainsUnsupportedPlatform(t *testing.T) {
	svc := newTestService(t, iosFleet(), 3)
	_, err := svc.Open(context.Background(), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if apiCode(err) != "NO_DEVICE_AVAILABLE" {
		t.Fatalf("android open err = %v, want NO_DEVICE_AVAILABLE", err)
	}
}

func TestOpenRequiresOptIn(t *testing.T) {
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: iosFleet()})
	_, err := svc.Open(context.Background(), "s-1", OpenRequest{})
	if apiCode(err) != "DEVICES_DISABLED" {
		t.Fatalf("open before setup err = %v, want DEVICES_DISABLED", err)
	}
	if Enabled(svc.cfg.DataDir) {
		t.Fatal("Enabled before setup")
	}
}

// Devices are a Developer mode preview: until the desktop turns them on, and
// again after it turns them off, every device action is refused, but status
// reads and giving a device back still work and the lease survives.
func TestDevicesNeedDeveloperMode(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := New(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) }})
	if _, err := svc.Setup(ctx); apiCode(err) != "DEVICES_UNAVAILABLE" {
		t.Fatalf("Setup while unavailable = %v, want DEVICES_UNAVAILABLE", err)
	}
	if Enabled(svc.cfg.DataDir) {
		t.Fatal("the opt-in was recorded while devices were unavailable")
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICES_UNAVAILABLE" {
		t.Fatalf("Open while unavailable = %v, want DEVICES_UNAVAILABLE", err)
	}
	if st := svc.Status(ctx); st.Available || st.State != SetupOff {
		t.Fatalf("status while unavailable = %+v, want unavailable and off", st)
	}

	svc.SetAvailable(true)
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatalf("Setup: %v", err)
	}
	if !svc.Offered() {
		t.Fatal("not offered with devices available and opted in")
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
		t.Fatalf("Open: %v", err)
	}

	svc.SetAvailable(false)
	if svc.Offered() {
		t.Fatal("offered after Developer mode turned off")
	}
	if st := svc.Status(ctx); st.Available || len(st.Leases) != 1 {
		t.Fatalf("status after turning off = %+v, want unavailable with the lease kept", st)
	}
	if _, err := svc.Screenshot(ctx, "s-1", ""); apiCode(err) != "DEVICES_UNAVAILABLE" {
		t.Fatalf("Screenshot while unavailable = %v, want DEVICES_UNAVAILABLE", err)
	}
	if _, _, _, err := svc.HubTarget(ctx, "s-1", ""); apiCode(err) != "DEVICES_UNAVAILABLE" {
		t.Fatalf("HubTarget while unavailable = %v, want DEVICES_UNAVAILABLE", err)
	}

	svc.SetAvailable(true)
	if _, err := svc.Screenshot(ctx, "s-1", ""); err != nil {
		t.Fatalf("Screenshot after turning back on: %v", err)
	}
	svc.SetAvailable(false)
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatalf("Close while unavailable: %v", err)
	}
	if _, ok := svc.Lease("s-1", ""); ok {
		t.Fatal("lease kept after Close")
	}
}

// Turning devices off ends a live stream: the hub connection's context is
// cancelled, so a viewer cannot keep driving the device.
func TestTurningDevicesOffEndsStreams(t *testing.T) {
	ctx := context.Background()
	svc := newTestService(t, iosFleet(), 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
		t.Fatal(err)
	}
	_, _, watch, err := svc.HubTarget(ctx, "s-1", "")
	if err != nil {
		t.Fatal(err)
	}
	svc.SetAvailable(false)
	select {
	case <-watch.Done():
	default:
		t.Fatal("stream still open after devices turned off")
	}
}

// The provider starts on boot only once devices are available: a machine with
// Developer mode off never runs the device tools.
func TestProviderStartsWhenAvailable(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	first := newAvailable(Config{DataDir: dir, Provider: iosFleet()})
	if _, err := first.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	svc := New(Config{DataDir: dir, Provider: iosFleet()})
	if st := svc.Status(ctx); st.State != SetupOff {
		t.Fatalf("state on boot = %q, want off until devices are available", st.State)
	}
	svc.SetAvailable(true)
	if st := svc.Status(ctx); st.State == SetupOff {
		t.Fatal("provider did not start when devices became available")
	}
}

func TestSetupFailureIsReportedAndRetried(t *testing.T) {
	p := iosFleet()
	p.readyErr = errors.New("npm missing")
	svc := newTestService(t, p, 3)
	_, err := svc.Open(context.Background(), "s-1", OpenRequest{})
	if apiCode(err) != "DEVICES_SETUP_FAILED" {
		t.Fatalf("open after failed setup err = %v, want DEVICES_SETUP_FAILED", err)
	}
	p.readyErr = nil
	if _, err := svc.Open(context.Background(), "s-1", OpenRequest{}); err != nil {
		t.Fatalf("open after fixing setup: %v", err)
	}
}

func TestEndedSessionsAndCloseFreeTheDevice(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	var mu sync.Mutex
	terminated := map[domain.SessionID]bool{}
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
		mu.Lock()
		defer mu.Unlock()
		return SessionInfo{Terminated: terminated[id]}, nil
	}})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	lease, err := svc.Open(ctx, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	terminated["s-1"] = true
	mu.Unlock()
	if status := svc.Status(ctx); len(status.Leases) != 0 {
		t.Fatalf("terminated session still holds %v", status.Leases)
	}
	if len(p.shutdowns) != 0 {
		t.Fatal("freeing an ended session's lease shut the device down")
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: lease.Device.ID}); err != nil {
		t.Fatalf("released device not reusable: %v", err)
	}
	if err := svc.Close(ctx, "s-2", "", true); err != nil {
		t.Fatal(err)
	}
	if len(p.shutdowns) != 1 || p.shutdowns[0] != lease.Device.ID {
		t.Fatalf("shutdowns = %v, want [%s]", p.shutdowns, lease.Device.ID)
	}
}

func TestInstallValidatesPathAndLease(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	if _, err := svc.Install(ctx, "s-1", "", "/tmp/x.app"); apiCode(err) != "NO_DEVICE_LEASE" {
		t.Fatalf("install without lease err = %v, want NO_DEVICE_LEASE", err)
	}
	if _, err := svc.Open(ctx, domain.SessionID("s-1"), OpenRequest{}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Install(ctx, "s-1", "", "relative.app"); apiCode(err) != "ARTIFACT_PATH_INVALID" {
		t.Fatalf("relative install err = %v, want ARTIFACT_PATH_INVALID", err)
	}
	app := filepath.Join(t.TempDir(), "App.app")
	if err := os.Mkdir(app, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Install(ctx, "s-1", "", app); err != nil {
		t.Fatal(err)
	}
	if len(p.installed) != 1 || p.installed[0] != app {
		t.Fatalf("installed = %v", p.installed)
	}
}

func TestBadInstallOrLaunchLeavesASleepingDeviceOff(t *testing.T) {
	p := iosFleet()
	svc, clock := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	clock.advance(defaultIdleSuspendAfter + time.Second)
	svc.suspendIdle(ctx)
	if held, _ := svc.Lease("s-1", ""); !held.Suspended {
		t.Fatal("device did not go to sleep")
	}
	p.setBooted("A", false)
	apk := filepath.Join(t.TempDir(), "app.apk")
	if err := os.WriteFile(apk, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Install(ctx, "s-1", "", filepath.Join(t.TempDir(), "missing.app")); apiCode(err) != "ARTIFACT_NOT_FOUND" {
		t.Fatalf("missing build err = %v, want ARTIFACT_NOT_FOUND", err)
	}
	if _, err := svc.Install(ctx, "s-1", "", apk); apiCode(err) != "ARTIFACT_WRONG_PLATFORM" {
		t.Fatalf("apk on iOS err = %v, want ARTIFACT_WRONG_PLATFORM", err)
	}
	if _, err := svc.Launch(ctx, "s-1", "", " "); apiCode(err) != "APP_ID_REQUIRED" {
		t.Fatalf("empty app id err = %v, want APP_ID_REQUIRED", err)
	}
	p.mu.Lock()
	booted := append([]string(nil), p.booted...)
	p.mu.Unlock()
	if !slices.Equal(booted, []string{"A"}) {
		t.Fatalf("booted %v, want only the first open", booted)
	}
	if held, _ := svc.Lease("s-1", ""); !held.Suspended {
		t.Fatal("a refused install or launch woke the device")
	}
}

func TestInstallChecksTheBuildOnTheDeviceAWakeReplacedItWith(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, 8*iosDeviceMemory)
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	clock.advance(defaultIdleSuspendAfter + time.Second)
	svc.suspendIdle(ctx)
	if held, _ := svc.Lease("s-1", ""); !held.Suspended {
		t.Fatal("device did not go to sleep")
	}
	p.removeDevice("A")
	p.bootErr = map[string]error{"A": errors.New("Invalid device: A")}
	p.platforms = []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS}, {Platform: ports.DevicePlatformAndroid, Available: true}}
	app := filepath.Join(t.TempDir(), "App.app")
	if err := os.Mkdir(app, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Install(ctx, "s-1", "", app); apiCode(err) != "ARTIFACT_WRONG_PLATFORM" {
		t.Fatalf("iOS build after the wake moved to Android err = %v, want ARTIFACT_WRONG_PLATFORM", err)
	}
	if len(p.installed) != 0 {
		t.Fatalf("installed %v on the replacement device", p.installed)
	}
}

func TestInstallRejectsAnotherPlatformsBuild(t *testing.T) {
	dir := t.TempDir()
	touch := func(name string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	iphone := ports.DeviceInfo{Name: "iPhone 17", Platform: ports.DevicePlatformIOS}
	pixel := ports.DeviceInfo{Name: "Pixel 9", Platform: ports.DevicePlatformAndroid}
	for _, tc := range []struct {
		device ports.DeviceInfo
		path   string
		isDir  bool
		want   string
	}{
		{iphone, touch("app-release.apk"), false, "Android build"},
		{iphone, touch("App.ipa"), false, "physical iPhones"},
		{iphone, touch("notes.txt"), false, "not an iOS Simulator app"},
		{pixel, filepath.Join(dir, "App.app"), true, "iOS build"},
		{pixel, touch("app.aab"), false, "app bundle"},
	} {
		if got := artifactMismatch(tc.device, tc.path, tc.isDir); !strings.Contains(got, tc.want) {
			t.Errorf("%s on %s: %q, want it to mention %q", filepath.Base(tc.path), tc.device.Name, got, tc.want)
		}
	}
	if got := artifactMismatch(iphone, filepath.Join(dir, "App.app"), true); got != "" {
		t.Errorf("a simulator .app was refused: %q", got)
	}
	if got := artifactMismatch(pixel, touch("app.apk"), false); got != "" {
		t.Errorf("an .apk was refused: %q", got)
	}
}

func TestOpenCloseAndEndedSessionsReleaseAgentClaims(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	ended := false
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
		return SessionInfo{Terminated: id == "s-1" && ended}, nil
	}})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "B"}); err != nil {
		t.Fatal(err)
	}
	ended = true
	svc.Status(ctx)
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "B"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Close(ctx, "s-2", "", false); err != nil {
		t.Fatal(err)
	}
	want := []string{"B keep=s-1", "B keep=", "B keep=s-2", "B keep="}
	if len(p.released) != len(want) {
		t.Fatalf("released = %v, want %v", p.released, want)
	}
	for i := range want {
		if p.released[i] != want[i] {
			t.Fatalf("released = %v, want %v", p.released, want)
		}
	}
}

func TestReusesOwnedDeviceBeforeBootingAnother(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	first, err := svc.Open(ctx, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	// The device stays booted after its session releases it; the next session
	// reuses it rather than booting a third while B belongs to someone else.
	for i := range p.devices {
		if p.devices[i].ID == first.Device.ID {
			p.devices[i].Booted = true
		}
	}
	second, err := svc.Open(ctx, "s-2", OpenRequest{Platform: ports.DevicePlatformIOS})
	if err != nil {
		t.Fatal(err)
	}
	if second.Device.ID != first.Device.ID {
		t.Fatalf("second lease = %s, want the device this service already booted (%s)", second.Device.ID, first.Device.ID)
	}
}

type pressingProvider struct {
	*fakeProvider
	pressed []string
	err     error
}

func (p *pressingProvider) PressButton(_ context.Context, d ports.DeviceInfo, session, button string) error {
	p.pressed = append(p.pressed, d.ID+" "+session+" "+button)
	return p.err
}

func newServiceWith(t *testing.T, p ports.DeviceProvider) *Service {
	t.Helper()
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) }})
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return svc
}

func TestPressButton(t *testing.T) {
	ctx := context.Background()
	newBase := func() *fakeProvider {
		return &fakeProvider{devices: []ports.DeviceInfo{{ID: "UDID-1", Name: "iPhone", Platform: ports.DevicePlatformIOS, Booted: true}}, platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}}}
	}
	p := &pressingProvider{fakeProvider: newBase()}
	svc := newServiceWith(t, p)

	if err := svc.PressButton(ctx, "aa-1", "", "recents"); err == nil {
		t.Fatal("pressed a button with no lease")
	}
	if _, err := svc.Open(ctx, "aa-1", OpenRequest{Platform: ports.DevicePlatformIOS}); err != nil {
		t.Fatal(err)
	}
	if err := svc.PressButton(ctx, "aa-1", "", "volume"); err == nil {
		t.Fatal("accepted an unknown button")
	}
	if err := svc.PressButton(ctx, "aa-1", "", "recents"); err != nil {
		t.Fatal(err)
	}
	if len(p.pressed) != 1 || p.pressed[0] != "UDID-1 aa-1 recents" {
		t.Fatalf("pressed = %v", p.pressed)
	}
	p.err = ports.ErrDeviceButtonUnsupported
	var apiErr *apierr.Error
	if err := svc.PressButton(ctx, "aa-1", "", "home"); !errors.As(err, &apiErr) || apiErr.Code != "DEVICE_BUTTON_UNSUPPORTED" {
		t.Fatalf("unsupported button = %v, want DEVICE_BUTTON_UNSUPPORTED so the caller uses the socket", err)
	}

	// A provider without the capability leaves every button to the socket.
	plain := newServiceWith(t, newBase())
	if _, err := plain.Open(ctx, "aa-2", OpenRequest{Platform: ports.DevicePlatformIOS}); err != nil {
		t.Fatal(err)
	}
	if err := plain.PressButton(ctx, "aa-2", "", "home"); !errors.As(err, &apiErr) || apiErr.Code != "DEVICE_BUTTON_UNSUPPORTED" {
		t.Fatalf("plain provider = %v", err)
	}
}

type tuningProvider struct {
	*fakeProvider
	mu    sync.Mutex
	calls []string
}

func (p *tuningProvider) SetStreamQuality(_ context.Context, d ports.DeviceInfo, q ports.DeviceStreamQuality) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls = append(p.calls, d.ID+" "+string(q))
	return nil
}

func (p *tuningProvider) seen() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.calls...)
}

func TestSetQualityAppliesAndResetsWhenTheLeaseEnds(t *testing.T) {
	ctx := context.Background()
	base := &fakeProvider{devices: []ports.DeviceInfo{{ID: "UDID-1", Name: "iPhone", Platform: ports.DevicePlatformIOS, Booted: true}}, platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}}}
	p := &tuningProvider{fakeProvider: base}
	svc := newServiceWith(t, p)

	if err := svc.SetQuality(ctx, "aa-1", "", ports.DeviceQualityLow); err == nil {
		t.Fatal("tuned a device the session does not hold")
	}
	if _, err := svc.Open(ctx, "aa-1", OpenRequest{Platform: ports.DevicePlatformIOS}); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetQuality(ctx, "aa-1", "", "turbo"); err == nil {
		t.Fatal("accepted an unknown quality")
	}
	if err := svc.SetQuality(ctx, "aa-1", "", ports.DeviceQualityLow); err != nil {
		t.Fatal(err)
	}
	if err := svc.Close(ctx, "aa-1", "", false); err != nil {
		t.Fatal(err)
	}
	if got := p.seen(); len(got) != 2 || got[0] != "UDID-1 low" || got[1] != "UDID-1 high" {
		t.Fatalf("tuned %v, want low while leased and high once released", got)
	}

	// A provider without a tuner says so instead of pretending.
	plain := newServiceWith(t, &fakeProvider{devices: base.devices, platforms: base.platforms})
	if _, err := plain.Open(ctx, "aa-2", OpenRequest{Platform: ports.DevicePlatformIOS}); err != nil {
		t.Fatal(err)
	}
	var apiErr *apierr.Error
	if err := plain.SetQuality(ctx, "aa-2", "", ports.DeviceQualityLow); !errors.As(err, &apiErr) || apiErr.Code != "DEVICE_QUALITY_UNSUPPORTED" {
		t.Fatalf("plain provider = %v", err)
	}
}

// waitRelisted waits for the refresh behind an aged read to land at.
func waitRelisted(t *testing.T, svc *Service, at time.Time) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		svc.mu.Lock()
		done := !svc.relisting && svc.listedAt.Equal(at)
		svc.mu.Unlock()
		if done {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the aged device list was never refreshed")
		}
		time.Sleep(time.Millisecond)
	}
}

// A device shut down outside AO reads as off on the session's lease, so the
// Device tab and the phone can say so instead of holding the last frame.
func TestLiveLeaseReportsADeviceShutDownOutsideAO(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	now := time.Unix(100, 0)
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Now: func() time.Time { return now }})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	lease, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"})
	if err != nil {
		t.Fatal(err)
	}
	p.setBooted(lease.Device.ID, true)
	if live, _ := svc.LiveLease(ctx, "s-1", ""); !live.Device.Booted {
		t.Fatal("a running device reads as off")
	}
	p.setBooted(lease.Device.ID, false)
	now = now.Add(liveListTTL + time.Second)
	// The aged list answers at once, without waiting on the device tools, and
	// is refreshed behind: the next read tells.
	if live, _ := svc.LiveLease(ctx, "s-1", ""); !live.Device.Booted {
		t.Fatal("a read past the list's age waited for a new list")
	}
	waitRelisted(t, svc, now)
	if live, _ := svc.LiveLease(ctx, "s-1", ""); live.Device.Booted {
		t.Fatal("a device shut down outside AO still reads as running")
	}
	if _, ok := svc.LiveLease(ctx, "s-2", ""); ok {
		t.Fatal("a session without a device has a live lease")
	}
}

// Each look at a running leased device tells the provider which boot it is on,
// so a reboot outside AO can be caught (see the local provider's NoteBooted).
// A device that is off is not reported.
func TestLiveLeaseTellsTheProviderWhichBootADeviceIsOn(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	now := time.Unix(100, 0)
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Now: func() time.Time { return now }})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	lease, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"})
	if err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	for i := range p.devices {
		if p.devices[i].ID == lease.Device.ID {
			p.devices[i].Booted, p.devices[i].BootID = true, "boot-2"
		}
	}
	p.noted = nil
	p.mu.Unlock()
	now = now.Add(liveListTTL + time.Second)
	// Open dropped the list: this read lists the device as it is now.
	if _, ok := svc.LiveLease(ctx, "s-1", ""); !ok {
		t.Fatal("no live lease")
	}
	p.setBooted(lease.Device.ID, false)
	now = now.Add(liveListTTL + time.Second)
	svc.LiveLease(ctx, "s-1", "") // aged: the boot was noted when it was fresh
	waitRelisted(t, svc, now)
	svc.LiveLease(ctx, "s-1", "")
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.noted) != 1 || p.noted[0] != lease.Device.ID+"@boot-2" {
		t.Fatalf("noted = %v, want the running device's boot once", p.noted)
	}
}

// While AO boots a device that was off, its lease reads as off: the stream is
// only ready when the boot returns, and a viewer that connected earlier got a
// black picture. Reopening a running device never reads as off.
func TestLiveLeaseReadsOffUntilTheBootReturns(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	gate := make(chan struct{})
	p.bootGate = gate
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); done <- err }()
	waitFor(t, func() bool {
		svc.mu.Lock()
		defer svc.mu.Unlock()
		return svc.booting[deviceKey(ports.DeviceInfo{ID: "A", Platform: ports.DevicePlatformIOS})]
	})
	p.setBooted("A", true) // the simulator says booted as soon as it starts
	svc.mu.Lock()
	svc.leases[slot{session: "s-1", platform: ports.DevicePlatformIOS}] = Lease{SessionID: "s-1", Device: ports.DeviceInfo{ID: "A", Platform: ports.DevicePlatformIOS}}
	svc.mu.Unlock()
	if live, _ := svc.LiveLease(ctx, "s-1", ""); live.Device.Booted {
		t.Fatal("a device still booting reads as running")
	}
	close(gate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if live, _ := svc.LiveLease(ctx, "s-1", ""); !live.Device.Booted {
		t.Fatal("a booted device reads as off")
	}
	// Reopening the running device does not mark it as starting.
	p.bootGate = make(chan struct{})
	go func() { _, err := svc.Open(ctx, "s-1", OpenRequest{}); done <- err }()
	time.Sleep(50 * time.Millisecond)
	svc.mu.Lock()
	marked := svc.booting[deviceKey(ports.DeviceInfo{ID: "A", Platform: ports.DevicePlatformIOS})]
	svc.mu.Unlock()
	close(p.bootGate)
	<-done
	if marked {
		t.Fatal("reopening a running device marked it as starting")
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition never held")
}

// An emulator that stops is listed by its AVD name instead of the serial it
// ran under: its lease still reads as off, and reopening boots it by name.
func TestStoppedEmulatorReadsOffAndReopensByName(t *testing.T) {
	ctx := context.Background()
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices:   []ports.DeviceInfo{{ID: "emulator-5554", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid, Booted: true}},
	}
	now := time.Unix(100, 0)
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Now: func() time.Time { return now }})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "emulator-5554"}); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	p.devices = []ports.DeviceInfo{{ID: "Pixel_9", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid}}
	p.booted = nil
	p.mu.Unlock()
	now = now.Add(liveListTTL + time.Second)
	if live, _ := svc.LiveLease(ctx, "s-1", ""); live.Device.Booted {
		t.Fatal("a stopped emulator still reads as running")
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.booted) != 1 || p.booted[0] != "Pixel_9" {
		t.Fatalf("reopen booted %v, want the AVD name Pixel_9", p.booted)
	}
}

func TestLiveLeaseReleasesAnEndedSessionsDevice(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	ended := false
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) {
		return SessionInfo{Terminated: ended}, nil
	}})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := svc.LiveLease(ctx, "s-1", ""); !ok {
		t.Fatal("a live session lost its device")
	}
	ended = true
	if _, ok := svc.LiveLease(ctx, "s-1", ""); ok {
		t.Fatal("an ended session's viewer still reads its device")
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatalf("the ended session's device was not freed: %v", err)
	}
}

// A machine with neither Xcode nor the Android SDK has nothing to run: turning
// device support on says what to install instead of downloading the tools, and
// does not record the opt-in.
func TestSetupRefusesWhenNothingCanRun(t *testing.T) {
	p := &fakeProvider{platforms: []ports.DevicePlatformAvailability{
		{Platform: ports.DevicePlatformIOS, Reason: "Install Xcode."},
		{Platform: ports.DevicePlatformAndroid, Reason: "Install the Android SDK."},
	}}
	dir := t.TempDir()
	svc := newAvailable(Config{DataDir: dir, Provider: p, MemoryBudget: iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) }})
	_, err := svc.Setup(context.Background())
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "NO_DEVICE_PLATFORM" {
		t.Fatalf("Setup = %v, want NO_DEVICE_PLATFORM", err)
	}
	if !strings.Contains(apiErr.Message, "iOS: Install Xcode.") || !strings.Contains(apiErr.Message, "Android: Install the Android SDK.") {
		t.Fatalf("message %q does not say what to install", apiErr.Message)
	}
	if Enabled(dir) {
		t.Fatal("the opt-in was recorded although nothing can run")
	}
	if st := svc.Status(context.Background()); st.State != SetupOff {
		t.Fatalf("state = %q, want off (no tools downloaded)", st.State)
	}
	// One platform is enough.
	p.platforms[1].Available = true
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatalf("Setup with Android available = %v", err)
	}
}

// Left to choose, an agent gets a phone on the newest OS: an app is mostly
// built for one, and an iPad or an old runtime is a surprise. The ladder still
// comes first (one this service booted, then one that is off).
func TestPickDevicePrefersAPhoneOnTheNewestOS(t *testing.T) {
	ios := func(id, version string, tablet, booted bool) ports.DeviceInfo {
		return ports.DeviceInfo{ID: id, Name: id, Platform: ports.DevicePlatformIOS, Version: version, Tablet: tablet, Booted: booted}
	}
	devices := []ports.DeviceInfo{
		ios("ipad-new", "iOS 26.5", true, false),
		ios("iphone-old", "iOS 18.2", false, false),
		ios("iphone-new", "iOS 26.5", false, false),
		ios("iphone-mid", "iOS 26.1", false, false),
	}
	got, err := pickDevice(devices, ports.DevicePlatformIOS, "", nil, nil, nil)
	if err != nil || got.ID != "iphone-new" {
		t.Fatalf("picked %q, %v; want the iPhone on iOS 26.5", got.ID, err)
	}
	// Taken: the next newest phone, still not the iPad.
	got, _ = pickDevice(devices, ports.DevicePlatformIOS, "", map[string]domain.SessionID{deviceKey(ios("iphone-new", "", false, false)): "other"}, nil, nil)
	if got.ID != "iphone-mid" {
		t.Fatalf("picked %q, want iphone-mid", got.ID)
	}
	// Only tablets left: a tablet still beats nothing.
	got, _ = pickDevice(devices[:1], ports.DevicePlatformIOS, "", nil, nil, nil)
	if got.ID != "ipad-new" {
		t.Fatalf("picked %q, want the iPad when it is all there is", got.ID)
	}
	// The ladder first: an old iPhone this service booted beats a newer one that is off.
	withOwned := append([]ports.DeviceInfo{ios("iphone-ours", "iOS 17.0", false, true)}, devices...)
	got, _ = pickDevice(withOwned, ports.DevicePlatformIOS, "", nil, map[string]bool{deviceKey(ios("iphone-ours", "", false, true)): true}, nil)
	if got.ID != "iphone-ours" {
		t.Fatalf("picked %q, want the running simulator this service booted", got.ID)
	}
	// A named device is taken as named.
	got, _ = pickDevice(devices, ports.DevicePlatformIOS, "ipad-new", nil, nil, nil)
	if got.ID != "ipad-new" {
		t.Fatalf("picked %q, want the named iPad", got.ID)
	}
}

func TestNewerVersion(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{
		{"iOS 26.5", "iOS 26.1", true},
		{"iOS 26.1", "iOS 26.5", false},
		{"iOS 26.0.1", "iOS 26.0", true},
		{"Android 15.0", "Android 9.0", true},
		{"iOS 18.2", "", true},
		{"", "iOS 18.2", false},
	} {
		if got := newerVersion(c.a, c.b); got != c.want {
			t.Errorf("newerVersion(%q, %q) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}

// A reopen waits on a boot; if the lease is closed meanwhile (and the device
// handed to someone else), the reopen must not bring the old lease back.
func TestReopenDoesNotBringBackALeaseClosedDuringItsBoot(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	p.setBooted("A", false) // shut down outside AO: the reopen boots it
	p.bootGate, p.bootEntered = make(chan struct{}), make(chan string, 1)
	done := make(chan error, 1)
	go func() { _, err := svc.Open(ctx, "s-1", OpenRequest{}); done <- err }()
	<-p.bootEntered
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	close(p.bootGate)
	if err := <-done; apiCode(err) != "DEVICE_LEASE_CHANGED" {
		t.Fatalf("reopen = %v, want DEVICE_LEASE_CHANGED", err)
	}
	if _, ok := svc.Lease("s-1", ""); ok {
		t.Fatal("a closed lease came back")
	}
}

// Two opens can both see a free slot before they boot; only one may commit.
func TestConcurrentOpensRespectTheCap(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 1)
	p.bootGate, p.bootEntered = make(chan struct{}), make(chan string, 2)
	results := make(chan error, 2)
	go func() { _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); results <- err }()
	go func() { _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "C"}); results <- err }()
	// One open reserves the only slot and boots; the other is refused before
	// it starts a device it could never keep.
	first := <-p.bootEntered
	if err := <-results; apiCode(err) != "NO_DEVICE_ROOM" {
		t.Fatalf("the losing open = %v, want NO_DEVICE_ROOM", err)
	}
	close(p.bootGate)
	if err := <-results; err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	booted, shutdowns := append([]string(nil), p.booted...), append([]string(nil), p.shutdowns...)
	p.mu.Unlock()
	if len(booted) != 1 || booted[0] != first || len(shutdowns) != 0 || len(svc.Status(ctx).Leases) != 1 {
		t.Fatalf("booted=%v shutdowns=%v leases=%d, want only the winner's device started and leased", booted, shutdowns, len(svc.Status(ctx).Leases))
	}
}

// While a released device's driver claims are still being closed (or it is
// shutting down), nobody else may take it: the cleanup would hit them.
func TestDeviceStaysReservedWhileItIsReleased(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	p.releaseGate = make(chan struct{})
	closed := make(chan error, 1)
	go func() { closed <- svc.Close(ctx, "s-1", "", true) }()
	deadline := time.Now().Add(2 * time.Second)
	var err error
	for time.Now().Before(deadline) {
		if _, err = svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); apiCode(err) == "DEVICE_IN_USE" {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("open during release = %v, want DEVICE_IN_USE", err)
	}
	if got, _ := svc.Open(ctx, "s-3", OpenRequest{Platform: ports.DevicePlatformIOS}); got.Device.ID == "A" {
		t.Fatal("an automatic pick took the device being released")
	}
	close(p.releaseGate)
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatalf("open after the release finished = %v", err)
	}
}

// A lookup that fails for any reason but "no such session" proves nothing:
// the lease stays. Not found, or terminated, frees it.
func TestLeaseSurvivesAFailedSessionLookup(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	var lookupErr error
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) },
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) { return SessionInfo{}, lookupErr }})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	lookupErr = errors.New("database is locked")
	svc.Status(ctx)
	if _, ok := svc.LiveLease(ctx, "s-1", ""); !ok {
		t.Fatal("a transient lookup error released the lease")
	}
	lookupErr = apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	if _, ok := svc.LiveLease(ctx, "s-1", ""); ok {
		t.Fatal("a session that no longer exists kept its device")
	}
}

// An emulator restarted under a new serial: the reopened lease, and the agent
// command bound to it, follow the new serial.
func TestReopenRebindsAnEmulatorWithANewSerial(t *testing.T) {
	ctx := context.Background()
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices:   []ports.DeviceInfo{{ID: "emulator-5554", Name: "pixel", Platform: ports.DevicePlatformAndroid, Booted: true}},
	}
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	p.devices = []ports.DeviceInfo{{ID: "pixel", Name: "pixel", Platform: ports.DevicePlatformAndroid}}
	p.bootID = func(ports.DeviceInfo) string { return "emulator-5556" }
	p.mu.Unlock()
	lease, err := svc.Open(ctx, "s-1", OpenRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if lease.Device.ID != "emulator-5556" || !strings.Contains(strings.Join(lease.AgentControl.Args, " "), "emulator-5556") {
		t.Fatalf("lease = %+v, want the device and its agent command on emulator-5556", lease)
	}
}

// Hub connections live as long as the lease they were opened under.
func TestHubTargetEndsWithTheLease(t *testing.T) {
	ctx := context.Background()
	svc := newTestService(t, iosFleet(), 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	_, _, watch, err := svc.HubTarget(ctx, "s-1", "")
	if err != nil {
		t.Fatal(err)
	}
	if watch.Err() != nil {
		t.Fatal("the lease's connections ended while it was held")
	}
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	select {
	case <-watch.Done():
	case <-time.After(time.Second):
		t.Fatal("releasing the device left its hub connections open")
	}
}

// A reopen that finishes after its lease changed must not rewrite the
// session's agent command: it would point a newer lease's command at the old
// device.
func TestStaleReopenDoesNotRebindTheAgentCommand(t *testing.T) {
	ctx := context.Background()
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices: []ports.DeviceInfo{
			{ID: "emulator-5554", Name: "pixel", Platform: ports.DevicePlatformAndroid, Booted: true},
			{ID: "emulator-5560", Name: "tablet", Platform: ports.DevicePlatformAndroid, Booted: true},
		},
	}
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "emulator-5554"}); err != nil {
		t.Fatal(err)
	}
	// The emulator stopped; reopening boots it back under a new serial, slowly.
	p.mu.Lock()
	p.devices[0] = ports.DeviceInfo{ID: "pixel", Name: "pixel", Platform: ports.DevicePlatformAndroid}
	p.bootID = func(ports.DeviceInfo) string { return "emulator-5556" }
	p.mu.Unlock()
	p.gateDevice, p.bootGate, p.bootEntered = "pixel", make(chan struct{}), make(chan string, 1)
	stale := make(chan error, 1)
	go func() { _, err := svc.Open(ctx, "s-1", OpenRequest{}); stale <- err }()
	<-p.bootEntered
	// Meanwhile the session moves to the other device.
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "emulator-5560"}); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	before := len(p.bound)
	p.mu.Unlock()
	close(p.bootGate)
	if err := <-stale; apiCode(err) != "DEVICE_LEASE_CHANGED" {
		t.Fatalf("stale reopen = %v, want DEVICE_LEASE_CHANGED", err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.bound) != before {
		t.Fatalf("the stale reopen rebound the command: %v", p.bound[before:])
	}
}

// A session whose lease ended loses its agent command; one that moved to
// another device keeps the new device's command.
func TestEndingALeaseRevokesTheAgentCommand(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "C"}); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	moved := len(p.revoked)
	p.mu.Unlock()
	if moved != 0 {
		t.Fatalf("moving to another device revoked the new command: %v", p.revoked)
	}
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.revoked) != 1 || p.revoked[0] != "s-1" {
		t.Fatalf("revoked = %v, want s-1 once its lease ended", p.revoked)
	}
}

// A viewer still connected to a session that was killed cannot keep reaching
// its device, and the device is freed.
func TestHubTargetRefusesAnEndedSession(t *testing.T) {
	ctx := context.Background()
	var terminated atomic.Bool
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: iosFleet(), MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) },
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) {
			return SessionInfo{Terminated: terminated.Load()}, nil
		}})
	t.Cleanup(func() { _ = svc.Shutdown() })
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	terminated.Store(true)
	if _, _, _, err := svc.HubTarget(ctx, "s-1", ""); apiCode(err) != "NO_DEVICE_LEASE" {
		t.Fatalf("hub target for an ended session = %v, want NO_DEVICE_LEASE", err)
	}
	if _, ok := svc.Lease("s-1", ""); ok {
		t.Fatal("the ended session kept its device")
	}
}

// An ended session frees its device on its own, without anyone asking.
func TestEndedSessionsAreReapedInTheBackground(t *testing.T) {
	previous := reapEvery
	reapEvery = 20 * time.Millisecond
	t.Cleanup(func() { reapEvery = previous })
	ctx := context.Background()
	var terminated atomic.Bool
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: iosFleet(), MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) },
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) {
			return SessionInfo{Terminated: terminated.Load()}, nil
		}})
	t.Cleanup(func() { _ = svc.Shutdown() })
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	terminated.Store(true)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := svc.Lease("s-1", ""); !ok {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("an ended session's device was never freed")
}

// A reap pass writes under the data dir, which the daemon (and t.TempDir) may
// remove once Shutdown returns, so Shutdown must wait for a pass in flight.
func TestShutdownWaitsForTheBackgroundReaper(t *testing.T) {
	previous := reapEvery
	reapEvery = 10 * time.Millisecond
	t.Cleanup(func() { reapEvery = previous })
	ctx := context.Background()
	var blocking atomic.Bool
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: iosFleet(), MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) },
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) {
			if blocking.Load() {
				select {
				case entered <- struct{}{}:
				default:
				}
				<-release
			}
			return SessionInfo{}, nil
		}})
	var shutDown atomic.Bool
	t.Cleanup(func() {
		unblock()
		if !shutDown.Load() {
			_ = svc.Shutdown()
		}
	})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	blocking.Store(true)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the background reaper never checked the leased session")
	}

	shutDown.Store(true)
	started, returned := make(chan struct{}), make(chan struct{})
	go func() {
		close(started)
		_ = svc.Shutdown()
		close(returned)
	}()
	// The window below must not elapse before Shutdown has even been called.
	<-started
	select {
	case <-returned:
		t.Fatal("Shutdown returned while a reap pass was still running")
	case <-time.After(100 * time.Millisecond):
	}
	unblock()
	select {
	case <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("Shutdown did not return after the reap pass finished")
	}
}

// A device another open is still booting is busy: its listed state is stale,
// and opening it again would reset it.
func TestADeviceBeingBootedIsBusy(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	p.gateDevice, p.bootGate, p.bootEntered = "A", make(chan struct{}), make(chan string, 1)
	first := make(chan error, 1)
	go func() { _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); first <- err }()
	<-p.bootEntered
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("open of a device being booted = %v, want DEVICE_IN_USE", err)
	}
	close(p.bootGate)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
}

// A simulator deleted after it was leased must not fail every open until a
// close: the lease goes, and an open that names no device gets another.
func TestOpenReplacesALeasedDeviceThatWasDeleted(t *testing.T) {
	p := iosFleet()
	svc := newTestService(t, p, 1)
	ctx := context.Background()
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	p.removeDevice("A")
	p.bootErr = map[string]error{"A": errors.New("Invalid device: A")}

	lease, err := svc.Open(ctx, "s-1", OpenRequest{})
	if err != nil {
		t.Fatalf("reopen after the device was deleted: %v", err)
	}
	if lease.Device.ID == "A" {
		t.Fatalf("lease still on the deleted device: %+v", lease)
	}
	if got, _ := svc.Lease("s-1", ""); got.Device.ID != lease.Device.ID {
		t.Fatalf("stored lease = %+v, want %s", got, lease.Device.ID)
	}
	if reloaded := newAvailable(Config{DataDir: svc.cfg.DataDir, Provider: p}); reloaded.leases[slot{session: "s-1", platform: ports.DevicePlatformIOS}].Device.ID != lease.Device.ID {
		t.Fatalf("saved lease = %+v, want %s", reloaded.leases[slot{session: "s-1", platform: ports.DevicePlatformIOS}], lease.Device.ID)
	}
}

func TestOpenNamingADeletedDeviceSaysItIsGone(t *testing.T) {
	p := iosFleet()
	svc := newTestService(t, p, 3)
	ctx := context.Background()
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	p.removeDevice("A")
	p.bootErr = map[string]error{"A": errors.New("Invalid device: A")}

	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); apiCode(err) != "DEVICE_NOT_FOUND" {
		t.Fatalf("open of a deleted device err = %v, want DEVICE_NOT_FOUND", err)
	}
	if _, held := svc.Lease("s-1", ""); held {
		t.Fatal("the deleted device's lease was kept")
	}
}

// A device that is still there but fails to boot keeps its lease: the
// failure may pass, and the session's device must not change under it.
func TestOpenKeepsTheLeaseOfAListedDeviceThatFailsToBoot(t *testing.T) {
	p := iosFleet()
	svc := newTestService(t, p, 3)
	ctx := context.Background()
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	p.setBooted("A", false)
	p.bootErr = map[string]error{"A": errors.New("boot timed out")}

	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICE_BOOT_FAILED" {
		t.Fatalf("reopen err = %v, want DEVICE_BOOT_FAILED", err)
	}
	if l, held := svc.Lease("s-1", ""); !held || l.Device.ID != "A" {
		t.Fatalf("lease = %+v (held %v), want A kept", l, held)
	}
}

// Failures the spec declares as 503s must not reach the API as raw errors
// (undeclared 500s).
func TestDeviceFailuresAreServiceUnavailable(t *testing.T) {
	ctx := context.Background()
	unavailable := func(t *testing.T, err error, code string) {
		t.Helper()
		var e *apierr.Error
		if !errors.As(err, &e) || e.Code != code || e.Kind != apierr.KindUnavailable {
			t.Fatalf("err = %#v, want unavailable %s", err, code)
		}
	}
	t.Run("agent command", func(t *testing.T) {
		p := iosFleet()
		p.controlErr = errors.New("disk full")
		svc := newTestService(t, p, 3)
		_, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "B"})
		unavailable(t, err, "DEVICE_CONTROL_FAILED")
	})
	t.Run("shutdown", func(t *testing.T) {
		p := iosFleet()
		p.shutdownErr = errors.New("simctl hung")
		svc := newTestService(t, p, 3)
		if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "B"}); err != nil {
			t.Fatal(err)
		}
		unavailable(t, svc.Close(ctx, "s-1", "", true), "DEVICE_SHUTDOWN_FAILED")
		if _, held := svc.Lease("s-1", ""); held {
			t.Fatal("lease kept after a failed shutdown")
		}
	})
	t.Run("still starting", func(t *testing.T) {
		p := iosFleet()
		p.readyGate = make(chan struct{})
		t.Cleanup(func() { close(p.readyGate) })
		svc := newTestService(t, p, 3)
		short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
		defer cancel()
		_, err := svc.Open(short, "s-1", OpenRequest{})
		unavailable(t, err, "DEVICES_NOT_READY")
	})
}

// platformListFails is a provider whose List succeeds while one platform's
// listing failed (simctl erroring while emulators still list).
type platformListFails struct {
	*fakeProvider
	failing ports.DevicePlatform
}

func (f platformListFails) ListPlatform(ctx context.Context, platform ports.DevicePlatform) ([]ports.DeviceInfo, error) {
	if platform == f.failing {
		return nil, errors.New("simctl list failed")
	}
	all, _ := f.List(ctx)
	var out []ports.DeviceInfo
	for _, d := range all {
		if d.Platform == platform {
			out = append(out, d)
		}
	}
	return out, nil
}

func (f platformListFails) ListReport(ctx context.Context) ([]ports.DeviceInfo, map[ports.DevicePlatform]string, error) {
	all, err := f.List(ctx)
	return all, map[ports.DevicePlatform]string{f.failing: "simctl list failed"}, err
}

// A simulator missing from a list whose iOS half failed may still exist:
// its lease is kept, not dropped as deleted.
func TestOpenKeepsALeaseWhenItsPlatformFailedToList(t *testing.T) {
	p := iosFleet()
	svc := newServiceWith(t, platformListFails{fakeProvider: p, failing: ports.DevicePlatformIOS})
	ctx := context.Background()
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	p.removeDevice("A")
	p.bootErr = map[string]error{"A": errors.New("simctl boot failed")}

	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICE_BOOT_FAILED" {
		t.Fatalf("reopen err = %v, want DEVICE_BOOT_FAILED", err)
	}
	if l, held := svc.Lease("s-1", ""); !held || l.Device.ID != "A" {
		t.Fatalf("lease = %+v (held %v), want A kept", l, held)
	}
}

// An emulator's serial is not its identity: a lease taken on emulator-5554
// still holds that AVD after it stops (listed by name) and another emulator
// takes the port, while the other emulator stays free to open.
func TestAndroidLeasesFollowTheAVDNotTheSerial(t *testing.T) {
	ctx := context.Background()
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices: []ports.DeviceInfo{
			{ID: "emulator-5554", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid, Booted: true},
			{ID: "Other", Name: "Other", Platform: ports.DevicePlatformAndroid},
		},
	}
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "emulator-5554"}); err != nil {
		t.Fatal(err)
	}
	// Pixel_9 stopped and is listed by its AVD name; Other now runs as emulator-5554.
	p.mu.Lock()
	p.devices = []ports.DeviceInfo{
		{ID: "Pixel_9", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid},
		{ID: "emulator-5554", Name: "Other", Platform: ports.DevicePlatformAndroid, Booted: true},
	}
	p.mu.Unlock()

	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "Pixel_9"}); apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("second session opening the leased AVD = %v, want DEVICE_IN_USE", err)
	}
	lease, err := svc.Open(ctx, "s-2", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if err != nil {
		t.Fatalf("second session opening any Android device: %v", err)
	}
	if lease.Device.Name != "Other" {
		t.Fatalf("second session got %+v, want the other AVD, never Pixel_9", lease.Device)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, id := range p.booted {
		if id == "Pixel_9" {
			t.Fatalf("booted %v: the leased AVD was booted for another session", p.booted)
		}
	}
}

// An open that fails after starting a device gives back its reservation and
// shuts the device down, so it neither runs on for nobody nor blocks the next
// open. A device that was already running is left alone.
func TestAFailedOpenRollsBackTheDeviceItStarted(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newTestService(t, p, 3)
	p.controlErr = errors.New("disk full")
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "A"}); apiCode(err) != "DEVICE_CONTROL_FAILED" {
		t.Fatalf("open = %v, want DEVICE_CONTROL_FAILED", err)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "B"}); apiCode(err) != "DEVICE_CONTROL_FAILED" {
		t.Fatalf("open of the running device = %v, want DEVICE_CONTROL_FAILED", err)
	}
	p.mu.Lock()
	shutdowns := append([]string(nil), p.shutdowns...)
	p.mu.Unlock()
	if len(shutdowns) != 1 || shutdowns[0] != "A" {
		t.Fatalf("shutdowns = %v, want only A, the device the failed open started", shutdowns)
	}
	svc.mu.Lock()
	reserved, owned := len(svc.reserved), svc.owned[deviceKey(ports.DeviceInfo{ID: "A", Platform: ports.DevicePlatformIOS})]
	svc.mu.Unlock()
	if reserved != 0 || owned {
		t.Fatalf("reserved=%d owned(A)=%v after a failed open, want nothing kept", reserved, owned)
	}
	p.mu.Lock()
	p.controlErr = nil
	p.mu.Unlock()
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatalf("the next open of A: %v", err)
	}
}

// endableSessions is a session lookup whose sessions end when told to.
type endableSessions struct {
	mu    sync.Mutex
	ended map[domain.SessionID]bool
}

func (e *endableSessions) end(id domain.SessionID) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ended == nil {
		e.ended = map[domain.SessionID]bool{}
	}
	e.ended[id] = true
}

func (e *endableSessions) lookup(_ context.Context, id domain.SessionID) (SessionInfo, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return SessionInfo{Terminated: e.ended[id]}, nil
}

func newEndableService(t *testing.T, dir string, p *fakeProvider, sessions *endableSessions) *Service {
	t.Helper()
	svc := newAvailable(Config{DataDir: dir, Provider: p, Sessions: sessions.lookup, Now: func() time.Time { return time.Unix(1, 0) }})
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		svc.mu.Lock()
		defer svc.mu.Unlock()
		return svc.state == SetupReady
	})
	return svc
}

func (f *fakeProvider) shutdownList() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.shutdowns...)
}

// openBooted opens the named device for a session and lists it as running,
// as the real provider does once the boot returns.
func openBooted(t *testing.T, svc *Service, p *fakeProvider, id domain.SessionID, device string) {
	t.Helper()
	if _, err := svc.Open(context.Background(), id, OpenRequest{DeviceID: device}); err != nil {
		t.Fatal(err)
	}
	p.setBooted(device, true)
}

// A simulator AO started for a session is powered off once that session ends,
// instead of running on for nobody (#9084).
func TestAnEndedSessionPowersOffTheDeviceAOStarted(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	openBooted(t, svc, p, "s-1", "A")

	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v while the session still holds its device", got)
	}
	sessions.end("s-1")
	svc.pruneEnded(ctx)
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 1 || got[0] != "A" {
		t.Fatalf("shutdowns = %v, want [A]", got)
	}
	svc.mu.Lock()
	owned, parked := len(svc.owned), len(svc.parked)
	svc.mu.Unlock()
	if owned != 0 || parked != 0 {
		t.Fatalf("owned=%d parked=%d after powering A off, want nothing kept", owned, parked)
	}
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 1 {
		t.Fatalf("shutdowns = %v, want A powered off once", got)
	}
}

// A device that was running before the session took it belongs to someone
// else (the user, another tool): the session ending leaves it on.
func TestAnEndedSessionLeavesADeviceItFoundRunning(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	openBooted(t, svc, p, "s-1", "B")
	sessions.end("s-1")
	svc.pruneEnded(ctx)
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v, want B left running", got)
	}
}

// `ao device close` keeps the device on for another session to take. If none
// does, it is powered off when the session that released it ends.
func TestAClosedDevicePowersOffWhenItsSessionEnds(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v while the releasing session is still running", got)
	}
	sessions.end("s-1")
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 1 || got[0] != "A" {
		t.Fatalf("shutdowns = %v, want [A]", got)
	}
}

// A released device another session took is that session's now: the first
// session ending leaves it on, and the second one ending powers it off.
func TestAParkedDeviceFollowsTheSessionThatTookIt(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	sessions.end("s-1")
	svc.pruneEnded(ctx)
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v, want A left on for s-2", got)
	}
	sessions.end("s-2")
	svc.pruneEnded(ctx)
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 1 || got[0] != "A" {
		t.Fatalf("shutdowns = %v, want [A] once s-2 ended", got)
	}
}

// A parked device someone already shut down is only forgotten, and a failed
// power-off is tried again on the next pass.
func TestRetiringSkipsStoppedDevicesAndRetriesFailures(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	openBooted(t, svc, p, "s-1", "A")
	openBooted(t, svc, p, "s-2", "C")
	p.setBooted("C", false)
	p.mu.Lock()
	p.shutdownErr = errors.New("hub busy")
	p.mu.Unlock()
	sessions.end("s-1")
	sessions.end("s-2")
	svc.pruneEnded(ctx)
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 1 || got[0] != "A" {
		t.Fatalf("shutdowns = %v, want only A tried (C is already off)", got)
	}
	p.mu.Lock()
	p.shutdownErr = nil
	p.mu.Unlock()
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 2 || got[1] != "A" {
		t.Fatalf("shutdowns = %v, want A tried again", got)
	}
	svc.mu.Lock()
	parked := len(svc.parked)
	svc.mu.Unlock()
	if parked != 0 {
		t.Fatalf("parked = %d, want nothing left", parked)
	}
}

// A device AO booted once and that has since stopped is no longer AO's: when
// the user boots it again and a session borrows it, the session ending leaves
// it on.
func TestAStoppedDeviceIsNoLongerAOs(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	// Shut down outside AO; a later open's listing sees it off.
	p.setBooted("A", false)
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "C"}); err != nil {
		t.Fatal(err)
	}
	// The user boots A themselves; s-3 borrows it, then ends with s-1.
	p.setBooted("A", true)
	if _, err := svc.Open(ctx, "s-3", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatal(err)
	}
	sessions.end("s-1")
	sessions.end("s-3")
	svc.pruneEnded(ctx)
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v, want the user's A left on", got)
	}
}

// A shutdown through `ao device close --shutdown` ends AO's claim on the
// device too.
func TestCloseWithShutdownForgetsTheDevice(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newEndableService(t, t.TempDir(), p, &endableSessions{})
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", true); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	owned, parked := svc.owned[deviceKey(ports.DeviceInfo{ID: "A", Platform: ports.DevicePlatformIOS})], len(svc.parked)
	svc.mu.Unlock()
	if owned || parked != 0 {
		t.Fatalf("owned(A)=%v parked=%d after shutting A down", owned, parked)
	}
}

// An emulator is powered off under the serial it runs under now, never the
// serial it ran under when parked, which another emulator may have taken.
func TestRetiringAnEmulatorUsesItsCurrentSerial(t *testing.T) {
	ctx := context.Background()
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices: []ports.DeviceInfo{
			{ID: "Pixel_9", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid},
			{ID: "Other", Name: "Other", Platform: ports.DevicePlatformAndroid},
		},
		bootID: func(ports.DeviceInfo) string { return "emulator-5554" },
	}
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "Pixel_9"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	// Pixel_9 restarted as emulator-5556; Other now runs as emulator-5554.
	p.mu.Lock()
	p.devices = []ports.DeviceInfo{
		{ID: "emulator-5556", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid, Booted: true},
		{ID: "emulator-5554", Name: "Other", Platform: ports.DevicePlatformAndroid, Booted: true},
	}
	p.mu.Unlock()
	sessions.end("s-1")
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 1 || got[0] != "emulator-5556" {
		t.Fatalf("shutdowns = %v, want [emulator-5556]", got)
	}
}

// The reaper powers the device off on its own, with nobody polling.
func TestTheReaperPowersOffAnEndedSessionsDevice(t *testing.T) {
	previous := reapEvery
	reapEvery = 20 * time.Millisecond
	t.Cleanup(func() { reapEvery = previous })
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, t.TempDir(), p, sessions)
	t.Cleanup(func() { _ = svc.Shutdown() })
	openBooted(t, svc, p, "s-1", "A")
	sessions.end("s-1")
	waitFor(t, func() bool { return len(p.shutdownList()) == 1 })
}

// savedParked reads the parked record a restarted daemon would load.
func savedParked(dir string) map[string]parkedDevice {
	_, _, _, parked := loadLeases(dir, time.Unix(1, 0))
	return parked
}

// The save that removes an ended lease already records the parked device, so
// a daemon that stops mid-release still powers it off after a restart.
func TestTheLeaseRemovalSavesTheParkedDevice(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	p := iosFleet()
	svc := newEndableService(t, dir, p, &endableSessions{})
	openBooted(t, svc, p, "s-1", "A")
	p.mu.Lock()
	p.releaseGate = make(chan struct{})
	p.mu.Unlock()
	done := make(chan error, 1)
	go func() { done <- svc.Close(ctx, "s-1", "", false) }()
	waitFor(t, func() bool {
		_, has := svc.Lease("s-1", "")
		return !has
	})
	if got := savedParked(dir)["ios:A"]; got.session != "s-1" {
		t.Fatalf("saved parked record mid-release = %+v, want A parked by s-1", got)
	}
	close(p.releaseGate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// The parked record stays saved while the power-off runs and goes only once
// it succeeded.
func TestRetiringKeepsTheRecordUntilTheShutdownSucceeds(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	p := iosFleet()
	sessions := &endableSessions{}
	svc := newEndableService(t, dir, p, sessions)
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	sessions.end("s-1")
	p.mu.Lock()
	p.shutdownGate = make(chan struct{})
	p.mu.Unlock()
	done := make(chan struct{})
	go func() { svc.retireParked(ctx); close(done) }()
	waitFor(t, func() bool {
		svc.mu.Lock()
		defer svc.mu.Unlock()
		return svc.releasing["ios:A"] > 0
	})
	if _, ok := savedParked(dir)["ios:A"]; !ok {
		t.Fatal("the parked record was dropped before the shutdown finished")
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "A"}); apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("opening A while it powers off = %v, want DEVICE_IN_USE", err)
	}
	close(p.shutdownGate)
	<-done
	if parked := savedParked(dir); len(parked) != 0 {
		t.Fatalf("saved parked = %v after the shutdown, want empty", parked)
	}
}

// iosListFails lists without its iOS devices, as List does when simctl failed
// while emulators still listed, and says so per platform.
type iosListFails struct{ *fakeProvider }

func (f iosListFails) List(ctx context.Context) ([]ports.DeviceInfo, error) {
	all, _ := f.fakeProvider.List(ctx)
	var out []ports.DeviceInfo
	for _, d := range all {
		if d.Platform != ports.DevicePlatformIOS {
			out = append(out, d)
		}
	}
	return out, nil
}

func (f iosListFails) ListPlatform(ctx context.Context, platform ports.DevicePlatform) ([]ports.DeviceInfo, error) {
	if platform == ports.DevicePlatformIOS {
		return nil, errors.New("simctl list failed")
	}
	return f.List(ctx)
}

// A parked simulator missing from a list whose iOS part failed is not taken
// for off: it stays parked for the next pass instead of being forgotten.
func TestRetiringKeepsADeviceWhosePlatformFailedToList(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	p := iosFleet()
	sessions := &endableSessions{}
	first := newEndableService(t, dir, p, sessions)
	openBooted(t, first, p, "s-1", "A")
	if err := first.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	sessions.end("s-1")
	svc := newAvailable(Config{DataDir: dir, Provider: iosListFails{p}, Sessions: sessions.lookup})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		svc.mu.Lock()
		defer svc.mu.Unlock()
		return svc.state == SetupReady
	})
	svc.retireParked(ctx)
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v, want none while iOS cannot list", got)
	}
	svc.mu.Lock()
	_, parked := svc.parked["ios:A"]
	owned := svc.owned["ios:A"]
	svc.mu.Unlock()
	if !parked || !owned {
		t.Fatalf("parked=%v owned=%v, want A kept for the next pass", parked, owned)
	}
}

// A listing taken before a boot finished may still show the device off:
// Open must not drop ownership on it.
func TestAListingFromBeforeABootDropsNothing(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	svc := newEndableService(t, t.TempDir(), p, &endableSessions{})
	stale, _ := p.List(ctx) // A still off
	svc.mu.Lock()
	listGen := svc.bootGen
	svc.mu.Unlock()
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	svc.forgetStoppedLocked(stale, listGen)
	_, parked := svc.parked["ios:A"]
	owned := svc.owned["ios:A"]
	current := svc.bootGen
	svc.mu.Unlock()
	if !parked || !owned {
		t.Fatalf("parked=%v owned=%v after a stale listing, want A kept", parked, owned)
	}
	// The same "off" seen with no boot since does drop it.
	svc.mu.Lock()
	svc.forgetStoppedLocked(stale, current)
	_, parked = svc.parked["ios:A"]
	svc.mu.Unlock()
	if parked {
		t.Fatal("a current listing showing A off kept it parked")
	}
}

// listDuring returns a listing taken before running during, so whatever
// during changes reads as stale.
type listDuring struct {
	*fakeProvider
	during func()
}

func (f listDuring) ListPlatform(ctx context.Context, platform ports.DevicePlatform) ([]ports.DeviceInfo, error) {
	all, _ := f.List(ctx)
	var out []ports.DeviceInfo
	for _, d := range all {
		if d.Platform == platform {
			out = append(out, d)
		}
	}
	if f.during != nil {
		f.during()
	}
	return out, nil
}

// A boot of the parked device while retirement lists devices cannot be
// undone by that stale "off": the new holder's records survive the pass.
func TestABootDuringRetirementKeepsTheNewRecords(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	sessions := &endableSessions{}
	var svc *Service
	provider := listDuring{fakeProvider: p, during: func() {
		openBooted(t, svc, p, "s-2", "A")
		if err := svc.Close(ctx, "s-2", "", false); err != nil {
			t.Error(err)
		}
	}}
	svc = newAvailable(Config{DataDir: t.TempDir(), Provider: provider, Sessions: sessions.lookup})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		svc.mu.Lock()
		defer svc.mu.Unlock()
		return svc.state == SetupReady
	})
	openBooted(t, svc, p, "s-1", "A")
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatal(err)
	}
	sessions.end("s-1")
	p.setBooted("A", false) // shut down outside AO: the listing reads it off
	svc.retireParked(ctx)
	svc.mu.Lock()
	cur, parked := svc.parked["ios:A"]
	owned := svc.owned["ios:A"]
	svc.mu.Unlock()
	if !parked || cur.session != "s-2" || !owned {
		t.Fatalf("parked=%v (by %s) owned=%v, want A owned and parked by s-2", parked, cur.session, owned)
	}
	if got := p.shutdownList(); len(got) != 0 {
		t.Fatalf("shutdowns = %v, want none: s-2 is still running", got)
	}
}

// A list read that a boot or a newer list overtook answers from its own list
// but does not keep it; with nothing in between, it is kept.
func TestADecisionReadKeepsItsListOnlyWhenNothingChangedMeanwhile(t *testing.T) {
	ctx := context.Background()
	p := iosFleet()
	now := time.Unix(100, 0)
	svc := newAvailable(Config{DataDir: t.TempDir(), Provider: p, Now: func() time.Time { return now }})
	if _, err := svc.Setup(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.awaitReady(ctx); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	device := p.devices[0]
	p.mu.Unlock()
	during := func(change func()) {
		t.Helper()
		now = now.Add(liveListTTL + time.Second) // aged: the read lists again
		var once sync.Once
		p.mu.Lock()
		p.listHook = func() { once.Do(change) }
		p.mu.Unlock()
		if _, ok := svc.listedDevice(ctx, device); !ok {
			t.Fatal("the read did not answer from its own list")
		}
		p.mu.Lock()
		p.listHook = nil
		p.mu.Unlock()
	}

	// A boot ends while the list is read: the list may show the device mid-boot.
	during(func() {
		svc.mu.Lock()
		svc.bootGen++
		svc.dropListLocked()
		svc.mu.Unlock()
	})
	svc.mu.Lock()
	kept := svc.listed
	svc.mu.Unlock()
	if kept != nil {
		t.Fatalf("kept %v, listed before a boot that ended meanwhile", kept)
	}

	// A refresh stores a newer list meanwhile: that one stays.
	newer := []ports.DeviceInfo{{ID: "newer", Platform: ports.DevicePlatformIOS}}
	during(func() {
		svc.mu.Lock()
		svc.keepListLocked(newer, nil)
		svc.mu.Unlock()
	})
	svc.mu.Lock()
	kept = svc.listed
	svc.mu.Unlock()
	if len(kept) != 1 || kept[0].ID != "newer" {
		t.Fatalf("kept %v over the newer list", kept)
	}

	// Nothing in between: the read's list is kept.
	now = now.Add(liveListTTL + time.Second)
	if _, ok := svc.listedDevice(ctx, device); !ok {
		t.Fatalf("device %s not listed", device.ID)
	}
	svc.mu.Lock()
	kept = svc.listed
	svc.mu.Unlock()
	if len(kept) == 0 || kept[0].ID == "newer" {
		t.Fatalf("kept %v, want the read's own list", kept)
	}
}

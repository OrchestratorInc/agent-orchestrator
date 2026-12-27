package devices

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// phoneFleet is a machine with one stopped emulator and a Pixel plugged in
// over USB, and an iPhone simulator that is running.
func phoneFleet() *fakeProvider {
	return &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}, {Platform: ports.DevicePlatformAndroid, Available: true}},
		devices: []ports.DeviceInfo{
			{ID: "A", Name: "iPhone A", Platform: ports.DevicePlatformIOS, Booted: true},
			{ID: "Pixel_9", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid},
			{ID: "69101XEA33V537", Name: "Google Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true},
		},
	}
}

func (f *fakeProvider) setProblem(id string, problem ports.DeviceProblem) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.devices {
		if f.devices[i].ID == id {
			f.devices[i].Problem = problem
			f.devices[i].Booted = problem == ""
		}
	}
}

func (f *fakeProvider) addDevice(d ports.DeviceInfo) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.devices = append(f.devices, d)
}

func (f *fakeProvider) coldBootsSoFar() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.coldBoots...)
}

// A connected phone is its owner's: an open that names no device boots an
// emulator rather than take the phone, and one with only a phone says there
// is no free device.
func TestOpenNeverPicksAConnectedPhoneUnasked(t *testing.T) {
	p := phoneFleet()
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	lease, err := svc.Open(context.Background(), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if err != nil {
		t.Fatal(err)
	}
	if lease.Device.ID != "Pixel_9" {
		t.Fatalf("picked %+v, want the emulator", lease.Device)
	}
	if _, err := svc.Open(context.Background(), "s-2", OpenRequest{Platform: ports.DevicePlatformAndroid}); apiCode(err) != "NO_FREE_DEVICE" {
		t.Fatalf("second open err = %v, want NO_FREE_DEVICE (the phone is not offered)", err)
	}
}

// Named, the phone is used as it is: no boot, and no room made for it even on
// a machine whose budget is full.
func TestOpenNamedPhoneNeedsNoBootAndNoRoom(t *testing.T) {
	p := phoneFleet()
	svc, _ := budgetService(t, p, iosDeviceMemory)
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	lease, err := svc.Open(AsViewer(context.Background()), "s-2", OpenRequest{DeviceID: "69101XEA33V537"})
	if err != nil {
		t.Fatalf("open phone: %v", err)
	}
	if !lease.Device.Physical || !lease.Device.Booted {
		t.Fatalf("lease device = %+v, want the running phone", lease.Device)
	}
	if got := p.coldBootsSoFar(); len(got) != 0 {
		t.Fatalf("cold boots %v, want none", got)
	}
	if got := p.shutdownsSoFar(); len(got) != 0 {
		t.Fatalf("shut down %v to make room, want nothing", got)
	}
	svc.mu.Lock()
	used, running := svc.usageLocked(nil)
	svc.mu.Unlock()
	if used != iosDeviceMemory || len(running) != 1 {
		t.Fatalf("usage = %d over %+v, want only the simulator counted", used, running)
	}
	// Nor while it is being opened: a phone's reservation holds no memory either.
	svc.mu.Lock()
	svc.reserved[deviceKey(lease.Device)+"-opening"] = reservation{slot: slot{session: "s-4", platform: ports.DevicePlatformAndroid}, physical: true}
	used, running = svc.usageLocked(nil)
	delete(svc.reserved, deviceKey(lease.Device)+"-opening")
	svc.mu.Unlock()
	if used != iosDeviceMemory || len(running) != 1 {
		t.Fatalf("usage with a phone being opened = %d over %+v, want only the simulator counted", used, running)
	}
	// Taken by name by another session: in use, like any device.
	if _, err := svc.Open(context.Background(), "s-3", OpenRequest{DeviceID: "69101XEA33V537"}); apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("open taken phone err = %v, want DEVICE_IN_USE", err)
	}
}

// A connected phone may be someone's own: only a person opens one. Once they
// have, the session's agent uses it until it is given back.
func TestOnlyAPersonOpensAConnectedPhone(t *testing.T) {
	p := phoneFleet()
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	agent, person := context.Background(), AsViewer(context.Background())
	for _, named := range []string{"69101XEA33V537", "Google Pixel 10a"} {
		_, err := svc.Open(agent, "s-1", OpenRequest{DeviceID: named})
		if apiCode(err) != "PHONE_NOT_PICKED" || !strings.Contains(err.Error(), "Device tab") {
			t.Fatalf("agent opened %q: err = %v, want PHONE_NOT_PICKED", named, err)
		}
	}
	if leases := svc.Leases("s-1"); len(leases) != 0 {
		t.Fatalf("leases = %+v after a refusal, want none", leases)
	}
	if _, err := svc.Open(person, "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatalf("a person's pick: %v", err)
	}
	for _, req := range []OpenRequest{{Platform: ports.DevicePlatformAndroid}, {DeviceID: "69101XEA33V537"}} {
		if lease, err := svc.Open(agent, "s-1", req); err != nil || !lease.Device.Physical {
			t.Fatalf("agent's open %+v after the pick = %+v, %v, want the phone", req, lease.Device, err)
		}
	}
	if err := svc.Close(agent, "s-1", ports.DevicePlatformAndroid, false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(agent, "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); apiCode(err) != "PHONE_NOT_PICKED" {
		t.Fatalf("agent reopened a phone given back: err = %v, want PHONE_NOT_PICKED", err)
	}
}

// Releasing a phone, even with "shut it down", leaves it on and free: it is
// never powered off, parked or claimed as AO's.
func TestReleasingAPhoneNeverShutsItDown(t *testing.T) {
	p := phoneFleet()
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Close(ctx, "s-1", "", true); err != nil {
		t.Fatalf("close: %v", err)
	}
	if got := p.shutdownsSoFar(); len(got) != 0 {
		t.Fatalf("shut down %v, want the phone left on", got)
	}
	key := "android:device:69101XEA33V537"
	if svc.owned[key] || svc.parked[key].session != "" {
		t.Fatalf("phone owned=%v parked=%+v, want neither", svc.owned[key], svc.parked[key])
	}
	if _, err := svc.Open(AsViewer(ctx), "s-2", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatalf("phone not free after release: %v", err)
	}
}

// A phone held but unused is not put to sleep to make room, nor by the
// reaper: AO did not start it, so it is not AO's to stop.
func TestIdlePhoneIsNeverPutToSleep(t *testing.T) {
	p := phoneFleet()
	svc, clock := budgetService(t, p, iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	clock.advance(24 * time.Hour)
	svc.suspendIdle(ctx)
	svc.retireParked(ctx)
	// The emulator needs room on a full budget: the idle phone is no help.
	openOn(t, svc, p, "s-2", OpenRequest{DeviceID: "Pixel_9"})
	if got := p.shutdownsSoFar(); len(got) != 0 {
		t.Fatalf("shut down %v, want the phone left on", got)
	}
	if held, ok := svc.Lease("s-1", ""); !ok || held.Suspended {
		t.Fatalf("s-1 lease = %+v (held %v), want the phone held awake", held, ok)
	}
}

// A phone waiting for its user to allow USB debugging is refused with what to
// do on it, not booted.
func TestOpenUnauthorizedPhoneSaysWhatToDo(t *testing.T) {
	p := phoneFleet()
	p.setProblem("69101XEA33V537", ports.DeviceProblemUnauthorized)
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	_, err := svc.Open(context.Background(), "s-1", OpenRequest{DeviceID: "69101XEA33V537"})
	if apiCode(err) != "DEVICE_NOT_READY" || !strings.Contains(err.Error(), "Allow USB debugging") {
		t.Fatalf("err = %v, want DEVICE_NOT_READY asking to allow USB debugging", err)
	}
	if got := p.coldBootsSoFar(); len(got) != 0 {
		t.Fatalf("cold boots %v, want none", got)
	}
}

// Unplugged, a held phone keeps its lease: viewers see it disconnected and an
// open says to plug it back in; plugged in again, it opens as before.
func TestUnpluggedPhoneKeepsItsLease(t *testing.T) {
	p := phoneFleet()
	svc, clock := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	phone := p.devices[2]
	p.removeDevice("69101XEA33V537")
	clock.advance(liveListTTL + time.Second)

	live := svc.LiveLeases(ctx, "s-1")
	if len(live) != 1 || live[0].Device.Booted || live[0].Device.Problem != ports.DeviceProblemDisconnected {
		t.Fatalf("live leases = %+v, want the phone held and disconnected", live)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICE_NOT_READY" || !strings.Contains(err.Error(), "not connected") {
		t.Fatalf("reopen err = %v, want DEVICE_NOT_READY saying it is not connected", err)
	}
	if held, ok := svc.Lease("s-1", ""); !ok || held.Device.ID != "69101XEA33V537" {
		t.Fatalf("lease = %+v (held %v), want it kept", held, ok)
	}
	if got := p.coldBootsSoFar(); len(got) != 0 {
		t.Fatalf("cold boots %v, want none", got)
	}

	p.addDevice(phone)
	clock.advance(liveListTTL + time.Second)
	lease, err := svc.Open(ctx, "s-1", OpenRequest{})
	if err != nil || !lease.Device.Booted || lease.Device.Problem != "" {
		t.Fatalf("reopen after plugging in = %+v, %v; want the running phone", lease.Device, err)
	}
	if live := svc.LiveLeases(ctx, "s-1"); len(live) != 1 || live[0].Device.Problem != "" || !live[0].Device.Booted {
		t.Fatalf("live leases = %+v, want the phone ready", live)
	}
}

// A phone missing from a list whose Android half failed (adb erroring while
// simulators still list) is not called unplugged: viewers see it connecting,
// and a reopen says the list failed and keeps the lease.
func TestPhoneUnseenWhileAdbFailsIsNotUnplugged(t *testing.T) {
	p := phoneFleet()
	svc, clock := budgetService(t, platformListFails{fakeProvider: p, failing: ports.DevicePlatformAndroid}, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	p.removeDevice("69101XEA33V537")
	clock.advance(liveListTTL + time.Second)

	for range 50 {
		live := svc.LiveLeases(ctx, "s-1")
		if len(live) != 1 || live[0].Device.Booted || live[0].Device.Problem != "" {
			t.Fatalf("live leases = %+v, want the phone held and connecting", live)
		}
		time.Sleep(2 * time.Millisecond)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICE_LIST_FAILED" {
		t.Fatalf("reopen err = %v, want DEVICE_LIST_FAILED", err)
	}
	if held, ok := svc.Lease("s-1", ""); !ok || held.Device.ID != "69101XEA33V537" {
		t.Fatalf("lease = %+v (held %v), want it kept", held, ok)
	}
}

// Once Android lists cleanly without it, a held phone reads as unplugged.
func TestPhoneMissingFromACleanAndroidListIsUnplugged(t *testing.T) {
	p := phoneFleet()
	svc, clock := budgetService(t, platformListFails{fakeProvider: p, failing: ports.DevicePlatformIOS}, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	p.removeDevice("69101XEA33V537")
	clock.advance(liveListTTL + time.Second)

	deadline := time.Now().Add(5 * time.Second)
	for {
		live := svc.LiveLeases(ctx, "s-1")
		if len(live) == 1 && !live[0].Device.Booted && live[0].Device.Problem == ports.DeviceProblemDisconnected {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("live leases = %+v, want the phone disconnected", live)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if _, err := svc.Open(ctx, "s-1", OpenRequest{}); apiCode(err) != "DEVICE_NOT_READY" {
		t.Fatalf("reopen err = %v, want DEVICE_NOT_READY", err)
	}
}

// A phone named like an AVD is still a different device: holding one does not
// take the other.
func TestPhoneAndEmulatorOfTheSameNameAreDistinct(t *testing.T) {
	emu := ports.DeviceInfo{ID: "emulator-5554", Name: "Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true}
	phone := ports.DeviceInfo{ID: "69101XEA33V537", Name: "Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true}
	if deviceKey(emu) == deviceKey(phone) {
		t.Fatalf("both key as %q", deviceKey(emu))
	}
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices:   []ports.DeviceInfo{emu, phone},
	}
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	lease, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "emulator-5554"})
	if err != nil || lease.Device.Physical {
		t.Fatalf("open emulator = %+v, %v; want the emulator", lease.Device, err)
	}
}

// After a daemon restart the lease still knows its device is a phone, so a
// release still leaves it on.
func TestPhoneLeaseSurvivesARestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	sessions := func(context.Context, domain.SessionID) (SessionInfo, error) { return SessionInfo{}, nil }
	start := func(p *fakeProvider) *Service {
		svc := newAvailable(Config{DataDir: dir, Provider: p, Sessions: sessions, MemoryBudget: 3 * iosDeviceMemory, Now: func() time.Time { return time.Unix(1, 0) }})
		t.Cleanup(func() { _ = svc.Shutdown() })
		if _, err := svc.Setup(ctx); err != nil {
			t.Fatal(err)
		}
		return svc
	}
	first := start(phoneFleet())
	if _, err := first.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	p := phoneFleet()
	second := start(p)
	held, ok := second.Lease("s-1", "")
	if !ok || !held.Device.Physical {
		t.Fatalf("after restart s-1 holds %+v (ok=%v), want the phone", held.Device, ok)
	}
	if err := second.Close(ctx, "s-1", "", true); err != nil {
		t.Fatal(err)
	}
	if got := p.shutdownsSoFar(); len(got) != 0 {
		t.Fatalf("shut down %v after restart, want the phone left on", got)
	}
}

// adb without the emulator tools: device support still turns on, and a named
// phone opens, while an emulator still cannot.
func TestPhonesOpenWithoutTheEmulatorTools(t *testing.T) {
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{
			{Platform: ports.DevicePlatformIOS, Reason: "no Xcode"},
			{Platform: ports.DevicePlatformAndroid, Reason: "missing avdmanager", Phones: true},
		},
		devices: []ports.DeviceInfo{{ID: "69101XEA33V537", Name: "Google Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true}},
	}
	svc, _ := budgetService(t, p, 3*iosDeviceMemory) // Setup must succeed
	ctx := context.Background()
	if _, err := svc.Open(ctx, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid}); apiCode(err) != "NO_DEVICE_AVAILABLE" {
		t.Fatalf("unnamed open err = %v, want NO_DEVICE_AVAILABLE", err)
	}
	lease, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid, DeviceID: "69101XEA33V537"})
	if err != nil {
		t.Fatalf("open the phone: %v", err)
	}
	if !lease.Device.Physical || lease.Device.ID != "69101XEA33V537" {
		t.Fatalf("lease = %+v, want the phone", lease.Device)
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{Platform: ports.DevicePlatformAndroid, DeviceID: "Nope"}); apiCode(err) != "NO_DEVICE_AVAILABLE" {
		t.Fatalf("open of an unknown device err = %v, want NO_DEVICE_AVAILABLE", err)
	}
	// Named without a platform, where the project (or the default order)
	// would pick iOS first: the phone's own platform wins.
	if err := svc.Close(ctx, "s-1", "", false); err != nil {
		t.Fatalf("close: %v", err)
	}
	for _, name := range []string{"69101XEA33V537", "Google Pixel 10a"} {
		lease, err := svc.Open(AsViewer(ctx), "s-3", OpenRequest{DeviceID: name})
		if err != nil || lease.Device.ID != "69101XEA33V537" {
			t.Fatalf("open %q without a platform: lease %+v, err %v", name, lease.Device, err)
		}
		if err := svc.Close(ctx, "s-3", "", false); err != nil {
			t.Fatalf("close: %v", err)
		}
	}
	// An explicit platform still holds.
	if _, err := svc.Open(ctx, "s-4", OpenRequest{Platform: ports.DevicePlatformIOS, DeviceID: "69101XEA33V537"}); apiCode(err) != "NO_DEVICE_AVAILABLE" {
		t.Fatalf("open as iOS err = %v, want NO_DEVICE_AVAILABLE", err)
	}
	// A phone that needs its user keeps its diagnostic even without emulator tools.
	p.setProblem("69101XEA33V537", ports.DeviceProblemUnauthorized)
	if _, err := svc.Open(ctx, "s-5", OpenRequest{Platform: ports.DevicePlatformAndroid, DeviceID: "69101XEA33V537"}); apiCode(err) != "DEVICE_NOT_READY" || !strings.Contains(err.Error(), "Allow USB debugging") {
		t.Fatalf("open unauthorized phone err = %v, want DEVICE_NOT_READY asking to allow USB debugging", err)
	}
}

// An agent told there is no free emulator learns whom to ask for the phone.
func TestNoFreeEmulatorPointsAtAConnectedPhone(t *testing.T) {
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices:   []ports.DeviceInfo{{ID: "69101XEA33V537", Name: "Google Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true}},
	}
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	_, err := svc.Open(context.Background(), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if apiCode(err) != "NO_FREE_DEVICE" || !strings.Contains(err.Error(), "pick the connected Google Pixel 10a in this session's Device tab") {
		t.Fatalf("err = %v, want NO_FREE_DEVICE naming the phone", err)
	}
}

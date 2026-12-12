package devices

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// viewOn opens as the Device tab does: a person looking, not an agent working.
func viewOn(t *testing.T, svc *Service, p *fakeProvider, id domain.SessionID, req OpenRequest) Lease {
	t.Helper()
	l, err := svc.Open(AsViewer(context.Background()), id, req)
	if err != nil {
		t.Fatalf("view for %s: %v", id, err)
	}
	p.setBooted(l.Device.ID, true)
	return l
}

// Switching a session's Device tab between its iOS and Android devices on a
// machine with room for one: the device just left gives way at once, both
// ways, instead of holding its room for evictIdleAfter.
func TestSwitchingTabsLetsTheDeviceJustLeftGiveWay(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, androidDeviceMemory)
	ios := viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	watching := svc.Watch("s-1", ports.DevicePlatformIOS)
	clock.advance(time.Minute)
	watching() // the tab switches to Android

	android := viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if l, _ := svc.Lease("s-1", ports.DevicePlatformIOS); !l.Suspended {
		t.Fatalf("ios lease = %+v, want it asleep for Android's room", l)
	}
	if got := p.shutdownsSoFar(); !slices.Equal(got, []string{ios.Device.ID}) {
		t.Fatalf("shut down %v, want %s", got, ios.Device.ID)
	}
	watching = svc.Watch("s-1", ports.DevicePlatformAndroid)
	clock.advance(time.Minute)
	watching() // and back to iOS

	p.setBooted(ios.Device.ID, false)
	woken := viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if woken.Suspended || woken.Device.ID != ios.Device.ID {
		t.Fatalf("ios after switching back = %+v, want it awake", woken)
	}
	if l, _ := svc.Lease("s-1", ports.DevicePlatformAndroid); !l.Suspended {
		t.Fatalf("android lease = %+v, want it asleep for iOS's room", l)
	}
	if got := p.shutdownsSoFar(); !slices.Equal(got, []string{ios.Device.ID, android.Device.ID}) {
		t.Fatalf("shut down %v, want iOS then Android", got)
	}
}

// Work holds a device whoever looks away from it: one an agent worked on
// through the daemon a minute ago keeps its room until evictIdleAfter.
func TestAnAgentsWorkKeepsItsDeviceFromGivingWay(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, androidDeviceMemory)
	ctx := context.Background()
	viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	if _, err := svc.Screenshot(ctx, "s-1", ports.DevicePlatformIOS); err != nil {
		t.Fatal(err)
	}
	clock.advance(time.Minute)
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid}); apiCode(err) != codeNoRoom {
		t.Fatalf("open a minute after the agent's screenshot = %v, want %s", err, codeNoRoom)
	}
	// A screenshot the Device tab fetches for its frames is looking, not work.
	if _, err := svc.Screenshot(AsViewer(ctx), "s-1", ports.DevicePlatformIOS); err != nil {
		t.Fatal(err)
	}
	clock.advance(evictIdleAfter)
	viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
	if l, _ := svc.Lease("s-1", ports.DevicePlatformIOS); !l.Suspended {
		t.Fatalf("ios lease = %+v, want it asleep once unworked for evictIdleAfter", l)
	}
}

// The agent's own device command is work too.
func TestTheAgentsCommandKeepsItsDeviceFromGivingWay(t *testing.T) {
	p := dualFleet()
	svc, clock := dualService(t, p, androidDeviceMemory)
	viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
	clock.advance(time.Minute)
	p.mu.Lock()
	p.agentUsed = map[string]time.Time{"s-1/ios": clock.Now()}
	p.mu.Unlock()
	if _, err := svc.Open(AsViewer(context.Background()), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid}); apiCode(err) != codeNoRoom {
		t.Fatalf("open while the agent drives iOS = %v, want %s", err, codeNoRoom)
	}
}

// Skimming sessions: a device a person looked at in another session, and
// left, gives way to the one they look at next, least recently seen first.
func TestSkimmingSessionsLetsADeviceLookedAtGiveWay(t *testing.T) {
	p := iosFleet()
	svc, clock := budgetService(t, p, iosDeviceMemory)
	viewOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	watching := svc.Watch("s-1", "")
	clock.advance(30 * time.Second)
	watching()
	viewOn(t, svc, p, "s-2", OpenRequest{DeviceID: "C"})
	if l, _ := svc.Lease("s-1", ""); !l.Suspended {
		t.Fatalf("s-1 lease = %+v, want it asleep for s-2's device", l)
	}
	if got := p.shutdownsSoFar(); !slices.Equal(got, []string{"A"}) {
		t.Fatalf("shut down %v, want A", got)
	}
}

// A restart counts as a look at every device, not work on it: right after an
// app update, a device nobody works on still gives way to one someone opens.
func TestARestartDoesNotHoldDevicesAgainstANewOne(t *testing.T) {
	p := iosFleet()
	svc, clock := budgetService(t, p, iosDeviceMemory)
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	clock.advance(time.Hour)
	restarted := newAvailable(Config{DataDir: svc.cfg.DataDir, Provider: p, MemoryBudget: iosDeviceMemory, Now: clock.Now,
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) { return SessionInfo{}, nil }})
	t.Cleanup(func() { _ = restarted.Shutdown() })
	if _, err := restarted.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := restarted.awaitReady(context.Background()); err != nil {
		t.Fatal(err)
	}
	viewOn(t, restarted, p, "s-2", OpenRequest{DeviceID: "C"})
	if held, _ := restarted.Lease("s-1", ""); !held.Suspended {
		t.Fatalf("s-1 lease = %+v, want it asleep for s-2's device", held)
	}
}

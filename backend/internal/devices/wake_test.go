package devices

import (
	"context"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Waking a sleeping device lists the machine's devices once: the list that
// tells whether it is still off also plans its room. Each list is a round
// trip to the hub plus simctl and the emulator tools.
func TestAWakeListsDevicesOnce(t *testing.T) {
	p := iosFleet()
	svc, clock := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	openOn(t, svc, p, "s-1", OpenRequest{DeviceID: "A"})
	clock.advance(time.Hour)
	svc.suspendIdle(ctx)
	if held, _ := svc.Lease("s-1", ""); !held.Suspended {
		t.Fatalf("lease %+v, want it asleep", held)
	}
	var lists atomic.Int32
	p.mu.Lock()
	p.listHook = func() { lists.Add(1) }
	p.mu.Unlock()
	woken, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{})
	if err != nil || woken.Suspended {
		t.Fatalf("wake = %+v, %v, want it awake", woken, err)
	}
	if got := lists.Load(); got != 1 {
		t.Fatalf("the wake listed devices %d times, want 1", got)
	}
}

// restoringProvider sets stream quality only when the test lets it.
type restoringProvider struct {
	*fakeProvider
	release  chan struct{}
	restored chan string
}

func (r *restoringProvider) RestoreStreamQuality(_ context.Context, device ports.DeviceInfo) {
	<-r.release
	r.restored <- device.ID
}

// A boot does not wait for the stream's quality to be set again (the hub
// takes over a second to answer it for an emulator): the open returns first,
// the quality follows, and Shutdown waits for it.
func TestStreamQualityIsRestoredAfterTheOpenReturns(t *testing.T) {
	p := &restoringProvider{fakeProvider: iosFleet(), release: make(chan struct{}), restored: make(chan string, 4)}
	svc := newAvailable(Config{
		DataDir: t.TempDir(), Provider: p, MemoryBudget: 3 * iosDeviceMemory,
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) { return SessionInfo{}, nil },
	})
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Open(context.Background(), "s-1", OpenRequest{DeviceID: "A"}); err != nil {
		t.Fatalf("open waited for the quality, or failed: %v", err)
	}
	stopped := make(chan error, 1)
	go func() { stopped <- svc.Shutdown() }()
	select {
	case <-stopped:
		t.Fatal("Shutdown returned while the quality was still being set")
	case <-time.After(50 * time.Millisecond):
	}
	close(p.release)
	if got := <-p.restored; got != "A" {
		t.Fatalf("restored %s, want A", got)
	}
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
}

// Swapping devices on a machine with memory to spare starts the new boot
// while the old device shuts down (an emulator saves its snapshot for
// seconds); short on memory, or with no spare beside the budget, the old one
// is off before the new one starts.
func TestMakingRoomOverlapsTheBootOnlyWithMemoryToSpare(t *testing.T) {
	for _, c := range []struct {
		name     string
		budget   int64
		pressure MemoryPressure
		overlap  bool
	}{
		{"spare memory", 5 << 30, PressureNormal, true},
		{"short on memory", 5 << 30, PressureWarning, false},
		{"no spare beside the budget", androidDeviceMemory, PressureNormal, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			p := dualFleet()
			svc, _ := dualService(t, p, c.budget)
			ios := viewOn(t, svc, p, "s-1", OpenRequest{Platform: ports.DevicePlatformIOS})
			setPressure(svc, c.pressure)
			gate, entered := make(chan struct{}), make(chan string, 4)
			p.mu.Lock()
			p.events, p.shutdownGate, p.shutdownEntered = nil, gate, entered
			p.mu.Unlock()
			opened := make(chan error, 1)
			go func() {
				_, err := svc.Open(AsViewer(context.Background()), "s-1", OpenRequest{Platform: ports.DevicePlatformAndroid})
				opened <- err
			}()
			booted := func() bool {
				p.mu.Lock()
				defer p.mu.Unlock()
				return slices.ContainsFunc(p.events, func(e string) bool { return strings.HasPrefix(e, "boot:") })
			}
			stalled := time.After(10 * time.Second)
			select {
			case <-entered:
			case <-stalled:
				t.Fatal("the ios device never started shutting down")
			}
			if c.overlap {
				// The boot starts while the shutdown is still held.
				for !booted() {
					select {
					case <-stalled:
						t.Fatal("the android boot did not start while ios was shutting down")
					case <-time.After(5 * time.Millisecond):
					}
				}
			} else {
				// Room for a wrong boot to show up before the shutdown finishes.
				time.Sleep(50 * time.Millisecond)
			}
			close(gate)
			if err := <-opened; err != nil {
				t.Fatalf("open android: %v", err)
			}
			// With overlap the open does not wait for the shutdown to end.
			var events []string
			for {
				p.mu.Lock()
				events = slices.Clone(p.events)
				p.mu.Unlock()
				if slices.Contains(events, "shutdown:"+ios.Device.ID) {
					break
				}
				select {
				case <-stalled:
					t.Fatalf("events = %v: %s never finished shutting down", events, ios.Device.ID)
				case <-time.After(5 * time.Millisecond):
				}
			}
			boot := slices.IndexFunc(events, func(e string) bool { return strings.HasPrefix(e, "boot:") })
			shut := slices.Index(events, "shutdown:"+ios.Device.ID)
			if boot < 0 || shut < 0 {
				t.Fatalf("events = %v, want a boot and %s's shutdown", events, ios.Device.ID)
			}
			if bootedFirst := boot < shut; bootedFirst != c.overlap {
				t.Fatalf("booted while %s was still shutting down = %v, want %v (events %v)", ios.Device.ID, bootedFirst, c.overlap, events)
			}
			if l, _ := svc.Lease("s-1", ports.DevicePlatformIOS); !l.Suspended {
				t.Fatalf("ios lease = %+v, want it asleep", l)
			}
		})
	}
}

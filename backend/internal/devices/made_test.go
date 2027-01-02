package devices

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// makerProvider is a fakeProvider that can also make and delete devices.
type makerProvider struct {
	*fakeProvider
	mk sync.Mutex
	// models are what can be made here, by platform; the first is the default.
	models  map[ports.DevicePlatform][]string
	made    []ports.MadeDevice
	deleted []string
	// tries counts the deletes asked for, refused ones included.
	tries   int
	renamed map[string]bool
	usedAt  map[string]time.Time
	// inspectErr and deleteErr fail those calls; onInspect runs before one.
	inspectErr error
	deleteErr  error
	onInspect  func()
	storage    string
}

func (m *makerProvider) ResolveModel(_ context.Context, platform ports.DevicePlatform, model string) (ports.DeviceSpec, error) {
	m.mk.Lock()
	defer m.mk.Unlock()
	for _, known := range m.models[platform] {
		id := strings.ToLower(strings.ReplaceAll(known, " ", "_"))
		if model == "" || strings.EqualFold(known, model) || id == model {
			return ports.DeviceSpec{Platform: platform, Model: known, ModelID: id, Version: "1"}, nil
		}
	}
	if len(m.models[platform]) == 0 {
		return ports.DeviceSpec{}, &ports.DeviceMakeError{Code: ports.DeviceRuntimeMissing, Message: "No OS image is installed."}
	}
	return ports.DeviceSpec{}, &ports.DeviceMakeError{Code: ports.DeviceModelUnknown, Message: "No " + model + " can be made."}
}

func (m *makerProvider) DeviceStorageDir(ports.DevicePlatform) string { return m.storage }

func (m *makerProvider) MakeDevice(_ context.Context, spec ports.DeviceSpec, owner string) (ports.MadeDevice, error) {
	m.mk.Lock()
	defer m.mk.Unlock()
	made := ports.MadeDevice{Platform: spec.Platform, ID: fmt.Sprintf("made-%d", len(m.made)+1), Name: spec.Model + " (" + owner + ")", Model: spec.Model, ModelID: spec.ModelID}
	m.made = append(m.made, made)
	listed := ports.DeviceInfo{ID: made.ID, Name: made.Name, Platform: made.Platform, Version: "1"}
	if made.Platform == ports.DevicePlatformAndroid {
		listed.Name = made.ID
	}
	m.mu.Lock()
	m.devices = append(m.devices, listed)
	m.mu.Unlock()
	return made, nil
}

func (m *makerProvider) InspectMade(_ context.Context, made ports.MadeDevice) (ports.MadeDeviceState, error) {
	m.mk.Lock()
	hook, err := m.onInspect, m.inspectErr
	m.mk.Unlock()
	if hook != nil {
		hook()
	}
	if err != nil {
		return ports.MadeDeviceState{}, err
	}
	m.mk.Lock()
	defer m.mk.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.devices {
		if d.ID == made.ID {
			return ports.MadeDeviceState{Present: true, Ours: !m.renamed[d.ID], Booted: d.Booted, UsedAt: m.usedAt[d.ID]}, nil
		}
	}
	return ports.MadeDeviceState{}, nil
}

func (m *makerProvider) DeleteMade(ctx context.Context, made ports.MadeDevice) error {
	m.mk.Lock()
	m.tries++
	m.mk.Unlock()
	state, err := m.InspectMade(ctx, made)
	if err != nil || !state.Present || !state.Ours || state.Booted {
		return errors.New("refused")
	}
	if m.deleteErr != nil {
		return m.deleteErr
	}
	m.removeDevice(made.ID)
	m.mk.Lock()
	defer m.mk.Unlock()
	m.deleted = append(m.deleted, made.ID)
	return nil
}

func (m *makerProvider) madeCount() int {
	m.mk.Lock()
	defer m.mk.Unlock()
	return len(m.made)
}

// madeLab is a service over a makerProvider, with sessions and a clock the
// test moves.
type madeLab struct {
	t   *testing.T
	p   *makerProvider
	svc *Service
	dir string
	mu  sync.Mutex
	now time.Time
	// over holds the sessions that are not open: nil for ended, else what
	// looking one up fails with.
	over map[domain.SessionID]error
	free int64
	// provider stands in for p, when set.
	provider ports.DeviceProvider
}

const labDisk = 500_000_000_000

func newMadeLab(t *testing.T, devices ...ports.DeviceInfo) *madeLab {
	t.Helper()
	lab := &madeLab{t: t, dir: t.TempDir(), now: time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC), over: map[domain.SessionID]error{}, free: labDisk / 2}
	lab.p = &makerProvider{
		fakeProvider: &fakeProvider{
			platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS, Available: true}, {Platform: ports.DevicePlatformAndroid, Available: true}},
			devices:   devices,
		},
		models:  map[ports.DevicePlatform][]string{ports.DevicePlatformIOS: {"iPhone 17 Pro", "iPhone Duo"}, ports.DevicePlatformAndroid: {"Pixel 9"}},
		renamed: map[string]bool{}, usedAt: map[string]time.Time{},
	}
	lab.start()
	if _, err := lab.svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return lab
}

// start builds the service, as a daemon start does.
func (l *madeLab) start() {
	if l.svc != nil {
		l.svc.Shutdown()
	}
	provider := l.provider
	if provider == nil {
		provider = l.p
	}
	l.svc = newAvailable(Config{
		DataDir: l.dir, Provider: provider, MemoryBudget: 20 * iosDeviceMemory,
		Now: func() time.Time { l.mu.Lock(); defer l.mu.Unlock(); return l.now },
		Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
			l.mu.Lock()
			defer l.mu.Unlock()
			err, over := l.over[id]
			return SessionInfo{Terminated: over && err == nil}, err
		},
		DiskSpace: func(string) (int64, int64, error) { l.mu.Lock(); defer l.mu.Unlock(); return l.free, labDisk, nil },
	})
	l.t.Cleanup(func() { l.svc.Shutdown() })
}

func (l *madeLab) pass(d time.Duration) { l.mu.Lock(); defer l.mu.Unlock(); l.now = l.now.Add(d) }

// end marks the session ended and lets the service notice, as the reaper does.
func (l *madeLab) end(id domain.SessionID) {
	l.mu.Lock()
	l.over[id] = nil
	l.mu.Unlock()
	l.svc.pruneEnded(context.Background())
	l.svc.retireParked(context.Background())
	l.svc.noteMadeSessions(context.Background())
}

func (l *madeLab) reopen(id domain.SessionID) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.over, id)
}

func (l *madeLab) open(id domain.SessionID, req OpenRequest) Lease {
	l.t.Helper()
	lease, err := l.svc.Open(context.Background(), id, req)
	if err != nil {
		l.t.Fatalf("open for %s: %v", id, err)
	}
	return lease
}

func simulator(id string) ports.DeviceInfo {
	return ports.DeviceInfo{ID: id, Name: "iPhone " + id, Platform: ports.DevicePlatformIOS}
}

func TestOpenMakesOneWhenNoneFree(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	if got := lab.open("s1", OpenRequest{}); got.Device.ID != "A" {
		t.Fatalf("s1 got %s, want the free simulator", got.Device.ID)
	}
	got := lab.open("s2", OpenRequest{})
	if got.Device.ID != "made-1" || !strings.Contains(got.Reason, "made this one") {
		t.Fatalf("s2 got %s (%s), want a new simulator", got.Device.ID, got.Reason)
	}
	if again := lab.open("s2", OpenRequest{}); again.Device.ID != "made-1" || again.Reason == got.Reason || lab.p.madeCount() != 1 {
		t.Fatalf("reopening got %s (%s), %d made", again.Device.ID, again.Reason, lab.p.madeCount())
	}
}

func TestOpenPrefersFreeDeviceOverMaking(t *testing.T) {
	lab := newMadeLab(t, simulator("A"), simulator("B"))
	lab.open("s1", OpenRequest{})
	lab.open("s2", OpenRequest{})
	if n := lab.p.madeCount(); n != 0 {
		t.Fatalf("made %d devices with two free", n)
	}
}

func TestOpenOwnSkipsFreeDevices(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	if got := lab.open("s1", OpenRequest{Own: true}); got.Device.ID != "made-1" {
		t.Fatalf("got %s, want a device of its own", got.Device.ID)
	}
}

func TestOpenOwnTwiceIsOneDevice(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.open("s1", OpenRequest{Own: true})
	lab.open("s1", OpenRequest{Model: "iphone 17 pro"})
	if n := lab.p.madeCount(); n != 1 {
		t.Fatalf("made %d, want 1", n)
	}
	if got := lab.open("s1", OpenRequest{Model: "iPhone Duo"}); got.Device.ID != "made-2" {
		t.Fatalf("another model got %s", got.Device.ID)
	}
	if got := lab.open("s1", OpenRequest{Model: "iPhone 17 Pro"}); got.Device.ID != "made-1" {
		t.Fatalf("back to the first model got %s", got.Device.ID)
	}
}

func TestModelByItsIDReopensTheDevice(t *testing.T) {
	lab := newMadeLab(t)
	req := OpenRequest{Platform: ports.DevicePlatformAndroid, Model: "pixel_9"}
	first := lab.open("s1", req)
	if again := lab.open("s1", req); again.Device.ID != first.Device.ID || lab.p.madeCount() != 1 {
		t.Fatalf("got %s then %s, made %d", first.Device.ID, again.Device.ID, lab.p.madeCount())
	}
}

func TestModelNamesItsPlatform(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.open("s1", OpenRequest{})
	if got := lab.open("s1", OpenRequest{Model: "Pixel 9"}); got.Device.Platform != ports.DevicePlatformAndroid {
		t.Fatalf("got %+v", got.Device)
	}
	if n := len(lab.svc.LiveLeases(context.Background(), "s1")); n != 2 {
		t.Fatalf("holds %d devices, want one of each", n)
	}
	if _, err := lab.svc.Open(context.Background(), "s1", OpenRequest{Own: true}); apiCode(err) != "DEVICE_PLATFORM_REQUIRED" {
		t.Fatalf("own with two held: %v", err)
	}
}

// Where only connected phones work, a plain open would answer with the user's
// phone the session holds.
func TestOwnNeverOpensAPhone(t *testing.T) {
	lab := newMadeLab(t, ports.DeviceInfo{ID: "PHONE", Name: "Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true})
	lab.p.platforms[1] = ports.DevicePlatformAvailability{Platform: ports.DevicePlatformAndroid, Reason: "No emulator.", Phones: true}
	if _, err := lab.svc.Open(AsViewer(context.Background()), "s2", OpenRequest{DeviceID: "PHONE", Platform: ports.DevicePlatformAndroid}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []domain.SessionID{"s1", "s2"} {
		for _, req := range []OpenRequest{{Model: "Pixel 9"}, {Own: true, Platform: ports.DevicePlatformAndroid}} {
			lease, err := lab.svc.Open(context.Background(), id, req)
			if apiCode(err) != "DEVICE_MAKE_UNSUPPORTED" || !strings.Contains(err.Error(), "No emulator.") || lease.SessionID != "" {
				t.Errorf("%s %+v: leased %q, err = %v", id, req, lease.Device.ID, err)
			}
		}
	}
}

func TestNoFreeDeviceSaysWhatToInstall(t *testing.T) {
	lab := newMadeLab(t)
	lab.p.models[ports.DevicePlatformIOS] = nil
	if _, err := lab.svc.Open(context.Background(), "s1", OpenRequest{Platform: ports.DevicePlatformIOS}); apiCode(err) != "DEVICE_RUNTIME_MISSING" {
		t.Fatalf("err = %v", err)
	}
}

func TestStatusSaysWhoseDeviceItIs(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	ios := lab.open("s1", OpenRequest{Own: true, Platform: ports.DevicePlatformIOS})
	android := lab.open("s2", OpenRequest{Own: true, Platform: ports.DevicePlatformAndroid})
	got := lab.svc.Status(context.Background()).MadeFor
	if len(got) != 2 || got[ios.Device.ID] != "s1" || got[android.Device.ID] != "s2" {
		t.Fatalf("made for %v", got)
	}
}

func TestConcurrentOwnOpensMakeOne(t *testing.T) {
	lab := newMadeLab(t)
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() { _, _ = lab.svc.Open(context.Background(), "s1", OpenRequest{Own: true}) })
	}
	wg.Wait()
	if n := lab.p.madeCount(); n != 1 {
		t.Fatalf("made %d, want 1", n)
	}
}

func TestUnnamedPickSkipsOthersDevices(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	if got := lab.open("s2", OpenRequest{}); got.Device.ID != "made-2" {
		t.Fatalf("s2 got %s, which is kept for s1", got.Device.ID)
	}
}

func TestNamedPickTakesKeptDevice(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	if got := lab.open("s2", OpenRequest{DeviceID: "made-1"}); got.Device.ID != "made-1" {
		t.Fatalf("got %s", got.Device.ID)
	}
	lab.reopen("s1")
	got := lab.open("s1", OpenRequest{})
	if got.Device.ID == "made-1" || !strings.Contains(got.Reason, "in use by another session") {
		t.Fatalf("s1 got %s (%s)", got.Device.ID, got.Reason)
	}
	if held := lab.svc.LiveLeases(context.Background(), "s2"); len(held) != 1 || held[0].Device.ID != "made-1" {
		t.Fatalf("s2 was interrupted: %+v", held)
	}
}

func TestOwnIsNeverAnotherSessionsOrAFreeDevice(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	for i := range 3 {
		mine := fmt.Sprintf("made-%d", i+1)
		if got := lab.open("s1", OpenRequest{Own: true}); got.Device.ID != mine {
			t.Fatalf("got %s, want %s", got.Device.ID, mine)
		}
		if err := lab.svc.Close(context.Background(), "s1", "", false); err != nil {
			t.Fatal(err)
		}
		lab.open(domain.SessionID("taker"+mine), OpenRequest{DeviceID: mine})
	}
}

func TestReopenedSessionGetsItsDeviceBack(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.open("s1", OpenRequest{Model: "iPhone Duo"})
	lab.end("s1")
	lab.pass(48 * time.Hour)
	lab.start()
	lab.reopen("s1")
	if got := lab.open("s1", OpenRequest{}); got.Device.ID != "made-1" {
		t.Fatalf("got %s, want its own simulator back", got.Device.ID)
	}
	if rec := lab.svc.made[0]; rec.EndedAt != nil {
		t.Fatal("the countdown still runs")
	}
}

func TestReopenAfterDeletionMakesTheSameModel(t *testing.T) {
	for name, remove := range map[string]func(*madeLab){
		"by Orchestrator": func(l *madeLab) { l.pass(73 * time.Hour); l.svc.sweepMade(context.Background()) },
		"by hand":         func(l *madeLab) { l.p.removeDevice("made-1") },
	} {
		t.Run(name, func(t *testing.T) {
			lab := newMadeLab(t, simulator("A"))
			lab.open("s1", OpenRequest{Model: "iPhone Duo"})
			lab.end("s1")
			remove(lab)
			lab.reopen("s1")
			got := lab.open("s1", OpenRequest{})
			if got.Device.Name != "iPhone Duo (s1)" || got.Device.ID != "made-2" || !strings.Contains(got.Reason, "Install the app again") {
				t.Fatalf("got %s %s (%s)", got.Device.ID, got.Device.Name, got.Reason)
			}
			if n := len(lab.svc.made); n != 1 {
				t.Fatalf("%d entries left, want the new one only", n)
			}
		})
	}
}

func TestDeviceDeletedByHandWhileHeldIsMadeAgain(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.open("s1", OpenRequest{Model: "iPhone Duo"})
	lab.p.removeDevice("made-1")
	lab.p.bootErr = map[string]error{"made-1": errors.New("no such device")}
	if got := lab.open("s1", OpenRequest{}); got.Device.Name != "iPhone Duo (s1)" || got.Device.ID != "made-2" {
		t.Fatalf("got %s %s", got.Device.ID, got.Device.Name)
	}
}

func TestReopenWhenItsModelCannotBeMade(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.open("s1", OpenRequest{Model: "iPhone Duo"})
	lab.end("s1")
	lab.p.removeDevice("made-1")
	lab.p.models[ports.DevicePlatformIOS] = []string{"iPhone 17 Pro"}
	lab.reopen("s1")
	if got := lab.open("s1", OpenRequest{}); got.Device.ID != "A" || !strings.Contains(got.Reason, "iPhone Duo") {
		t.Fatalf("got %s (%s)", got.Device.ID, got.Reason)
	}
}

func TestRenamedDeviceIsItsUsers(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.p.renamed["made-1"] = true
	lab.reopen("s1")
	lab.open("s1", OpenRequest{Own: true})
	if len(lab.svc.made) != 1 || lab.svc.made[0].ID != "made-2" {
		t.Fatalf("entries %+v, want only the new device", lab.svc.made)
	}
}

func TestDiskLimitScalesWithDisk(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.free = labDisk/50 - 1
	if _, err := lab.svc.Open(context.Background(), "s1", OpenRequest{Own: true}); apiCode(err) != "DEVICE_DISK_LOW" || !strings.Contains(err.Error(), "10.0 GB") {
		t.Fatalf("err = %v", err)
	}
	lab.open("s1", OpenRequest{})
	_, err := lab.svc.Open(context.Background(), "s2", OpenRequest{})
	if apiCode(err) != "DEVICE_DISK_LOW" || !strings.Contains(err.Error(), "No free iOS device") || !strings.Contains(err.Error(), "free disk space") {
		t.Fatalf("none free on a full disk: %v", err)
	}
	lab.free = labDisk / 50
	lab.open("s2", OpenRequest{})
}

func TestUnreadableDiskDoesNotBlock(t *testing.T) {
	lab := newMadeLab(t)
	lab.svc.cfg.DiskSpace = func(string) (int64, int64, error) { return 0, 0, errors.New("no") }
	lab.open("s1", OpenRequest{Own: true})
}

func TestDiskSpaceReadsTheNearestFolder(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("disk space is not read on Windows")
	}
	free, total, err := diskSpace(filepath.Join(t.TempDir(), "not", "there", "yet"))
	if err != nil || total <= 0 || free <= 0 || free > total {
		t.Fatalf("free %d of %d, %v", free, total, err)
	}
}

func TestUnsavableRecordRemovesDevice(t *testing.T) {
	lab := newMadeLab(t)
	if err := os.MkdirAll(filepath.Join(madePath(lab.dir), "blocked"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.svc.Open(context.Background(), "s1", OpenRequest{Own: true}); apiCode(err) != "DEVICE_MAKE_FAILED" {
		t.Fatalf("err = %v", err)
	}
	if !slices.Equal(lab.p.deleted, []string{"made-1"}) || len(lab.svc.made) != 0 {
		t.Fatalf("deleted %v, entries %v", lab.p.deleted, lab.svc.made)
	}
}

func TestProviderWithoutMakerAnswersAsBefore(t *testing.T) {
	p := iosFleet()
	p.devices = nil
	svc := newTestService(t, p, 3)
	if _, err := svc.Open(context.Background(), "s1", OpenRequest{}); apiCode(err) != "NO_FREE_DEVICE" || !strings.Contains(err.Error(), "Create an iOS Simulator in Xcode") {
		t.Fatalf("err = %v", err)
	}
	if _, err := svc.Open(context.Background(), "s1", OpenRequest{Own: true}); apiCode(err) != "DEVICE_MAKE_UNSUPPORTED" {
		t.Fatalf("own: %v", err)
	}
}

func TestOwnWithADeviceIsRefused(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	_, err := lab.svc.Open(context.Background(), "s1", OpenRequest{Own: true, DeviceID: "A"})
	var e *apierr.Error
	if !errors.As(err, &e) || e.Code != "DEVICE_OPEN_INVALID" {
		t.Fatalf("err = %v", err)
	}
}

func TestMadeRecordSurvivesRestart(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	want := lab.svc.made[0]
	lab.start()
	if len(lab.svc.made) != 1 {
		t.Fatalf("loaded %d entries", len(lab.svc.made))
	}
	got := lab.svc.made[0]
	if got.MadeDevice != want.MadeDevice || got.Session != "s1" || got.EndedAt == nil || !got.EndedAt.Equal(*want.EndedAt) || !got.MadeAt.Equal(want.MadeAt) {
		t.Fatalf("loaded %+v, want %+v", got, want)
	}
}

func TestMadeRecordDamagedIsSetAside(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	if err := os.WriteFile(madePath(lab.dir), []byte(`{"devices":[{`), 0o600); err != nil {
		t.Fatal(err)
	}
	lab.start()
	if len(lab.svc.made) != 0 {
		t.Fatalf("read %+v from a damaged file", lab.svc.made)
	}
	lab.open("s2", OpenRequest{Own: true})
	kept, _ := filepath.Glob(madePath(lab.dir) + ".damaged-*")
	if len(kept) != 1 {
		t.Fatalf("the damaged file was not kept: %v", kept)
	}
	lab.end("s1")
	lab.pass(30 * 24 * time.Hour)
	lab.svc.sweepMade(context.Background())
	if len(lab.p.deleted) != 0 {
		t.Fatalf("deleted %v without a record of making it", lab.p.deleted)
	}
}

func (l *madeLab) sweep() int { return l.svc.sweepMade(context.Background()) }

func TestSweepMadeDeletes(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.open("s1", OpenRequest{Own: true})
	lab.open("s2", OpenRequest{Own: true})
	lab.open("s1", OpenRequest{Platform: ports.DevicePlatformAndroid, Own: true})
	lab.end("s1")
	lab.pass(keepMadeFor - time.Second)
	if n := lab.sweep(); n != 0 {
		t.Fatalf("deleted %d before the time was up", n)
	}
	lab.pass(time.Second)
	if n := lab.sweep(); n != 2 || !slices.Equal(lab.p.deleted, []string{"made-1", "made-3"}) {
		t.Fatalf("deleted %v", lab.p.deleted)
	}
	if n := lab.sweep(); n != 0 {
		t.Fatalf("deleted %d a second time", n)
	}
}

func TestSweepMadeKeeps(t *testing.T) {
	for name, hinder := range map[string]func(*madeLab){
		"session open":    func(l *madeLab) { l.reopen("s1") },
		"lookup failed":   func(l *madeLab) { l.over["s1"] = errors.New("database is locked") },
		"used since":      func(l *madeLab) { l.p.usedAt["made-1"] = l.now.Add(-time.Hour) },
		"running":         func(l *madeLab) { l.p.setBooted("made-1", true) },
		"held by another": func(l *madeLab) { l.open("s2", OpenRequest{DeviceID: "made-1"}); l.p.setBooted("made-1", false) },
		"being opened":    func(l *madeLab) { l.svc.reserved = map[string]reservation{"ios:made-1": {}} },
		"being started":   func(l *madeLab) { l.svc.booting = map[string]bool{"ios:made-1": true} },
		"being released":  func(l *madeLab) { l.svc.releasing = map[string]int{"ios:made-1": 1} },
		"build running":   func(l *madeLab) { l.p.inUse = map[string]bool{"made-1": true} },
		"renamed":         func(l *madeLab) { l.p.renamed["made-1"] = true },
		"unreadable":      func(l *madeLab) { l.p.inspectErr = errors.New("simctl failed") },
		"not recorded":    func(l *madeLab) { l.svc.made = nil },
		"deleted by hand": func(l *madeLab) { l.p.removeDevice("made-1") },
		"no countdown":    func(l *madeLab) { l.svc.made[0].EndedAt = nil },
	} {
		t.Run(name, func(t *testing.T) {
			lab := newMadeLab(t)
			lab.open("s1", OpenRequest{Own: true})
			lab.end("s1")
			lab.pass(30 * 24 * time.Hour)
			hinder(lab)
			if n := lab.sweep(); n != 0 || lab.p.tries != 0 {
				t.Fatalf("counted %d deleted after %d tries", n, lab.p.tries)
			}
		})
	}
}

func TestFailedLookupLeavesTheCountdown(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.over["s1"] = errors.New("database is locked")
	lab.svc.noteMadeSessions(context.Background())
	if lab.svc.made[0].EndedAt != nil {
		t.Fatal("a failed lookup read as an ended session")
	}
	lab.end("s1")
	lab.over["s1"] = errors.New("database is locked")
	lab.svc.noteMadeSessions(context.Background())
	if lab.svc.made[0].EndedAt == nil {
		t.Fatal("a failed lookup read as a reopened session")
	}
}

func TestCountdownRestartsAfterSecondEnd(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(70 * time.Hour)
	lab.reopen("s1")
	lab.svc.noteMadeSessions(context.Background())
	lab.pass(time.Hour)
	lab.end("s1")
	lab.pass(70 * time.Hour)
	if n := lab.sweep(); n != 0 {
		t.Fatal("deleted 70 hours after the second end")
	}
	lab.pass(2 * time.Hour)
	if n := lab.sweep(); n != 1 {
		t.Fatal("kept 72 hours after the second end")
	}
}

func TestSweepMadeRechecksSession(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(100 * time.Hour)
	lab.p.onInspect = func() { lab.reopen("s1") }
	if n := lab.sweep(); n != 0 {
		t.Fatal("deleted the device of a session that had just come back")
	}
	if got := lab.open("s1", OpenRequest{}); got.Device.ID != "made-1" {
		t.Fatalf("got %s", got.Device.ID)
	}
}

func TestOpenDuringDeletionGetsANewDevice(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(100 * time.Hour)
	opened := make(chan Lease, 1)
	inspections := 0
	lab.p.onInspect = func() {
		// The second look is DeleteMade's own, past the last session check.
		if inspections++; inspections == 2 {
			lab.reopen("s1")
			go func() {
				lease, _ := lab.svc.Open(context.Background(), "s1", OpenRequest{})
				opened <- lease
			}()
			time.Sleep(20 * time.Millisecond)
		}
	}
	if n := lab.sweep(); n != 1 {
		t.Fatalf("deleted %d", n)
	}
	if got := <-opened; got.Device.ID != "made-2" {
		t.Fatalf("got %+v", got)
	}
}

func TestFailedDeleteIsTriedAgain(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(100 * time.Hour)
	lab.p.deleteErr = errors.New("simctl failed")
	if n := lab.sweep(); n != 0 {
		t.Fatalf("counted %d failed deletes", n)
	}
	lab.p.deleteErr = nil
	if n := lab.sweep(); n != 1 {
		t.Fatal("did not try again")
	}
}

func TestSweepMadeRunsWithSupportOff(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(100 * time.Hour)
	lab.start()
	if err := os.Remove(markerPath(lab.dir)); err != nil {
		t.Fatal(err)
	}
	if n := lab.sweep(); n != 1 {
		t.Fatal("left a device behind with device support off")
	}
}

func TestDeletedRecordGoesWithItsSession(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.over["s1"] = apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	lab.svc.pruneEnded(context.Background())
	lab.svc.retireParked(context.Background())
	lab.svc.noteMadeSessions(context.Background())
	if len(lab.svc.made) != 1 || lab.svc.made[0].EndedAt == nil {
		t.Fatalf("entries %+v, want the device still recorded and counting down", lab.svc.made)
	}
	lab.pass(100 * time.Hour)
	if n := lab.sweep(); n != 1 {
		t.Fatal("kept the device of a session that was deleted")
	}
	lab.svc.noteMadeSessions(context.Background())
	if len(lab.svc.made) != 0 {
		t.Fatalf("entries left: %+v", lab.svc.made)
	}
}

// An archived session stays in the store, so its entries need an end too.
func TestDeletedRecordGoesInTime(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(100 * time.Hour)
	if n := lab.sweep(); n != 1 {
		t.Fatalf("deleted %d", n)
	}
	lab.pass(forgetDeletedAfter - time.Hour)
	lab.svc.noteMadeSessions(context.Background())
	if len(lab.svc.made) != 1 {
		t.Fatal("forgot the model too soon")
	}
	lab.pass(2 * time.Hour)
	lab.svc.noteMadeSessions(context.Background())
	if len(lab.svc.made) != 0 {
		t.Fatalf("entries left: %+v", lab.svc.made)
	}
}

func TestSweepMadeKeepsTheRecord(t *testing.T) {
	lab := newMadeLab(t)
	lab.open("s1", OpenRequest{Own: true})
	lab.end("s1")
	lab.pass(100 * time.Hour)
	lab.p.inspectErr = errors.New("simctl failed")
	lab.sweep()
	if len(lab.svc.made) != 1 || lab.svc.made[0].DeletedAt != nil {
		t.Fatalf("after a failed check: %+v", lab.svc.made)
	}
	lab.p.inspectErr = nil
	lab.p.removeDevice("made-1")
	lab.sweep()
	if len(lab.svc.made) != 1 || lab.svc.made[0].DeletedAt == nil {
		t.Fatalf("after a delete by hand: %+v", lab.svc.made)
	}
}

func TestReopenWaitsForItsDeviceToSwitchOff(t *testing.T) {
	lab := newMadeLab(t, simulator("A"))
	lab.open("s1", OpenRequest{Own: true})
	lab.p.shutdownGate, lab.p.shutdownEntered = make(chan struct{}), make(chan string, 1)
	ended := make(chan struct{})
	go func() { defer close(ended); lab.end("s1") }()
	<-lab.p.shutdownEntered
	lab.reopen("s1")
	time.AfterFunc(50*time.Millisecond, func() { close(lab.p.shutdownGate) })
	if got := lab.open("s1", OpenRequest{}); got.Device.ID != "made-1" {
		t.Fatalf("got %s", got.Device.ID)
	}
	<-ended
}

func TestStatusSaysWhichPlatformsCanMakeADevice(t *testing.T) {
	lab := newMadeLab(t)
	lab.p.platforms[1].Available = false
	lab.p.platforms[1].Phones = true
	for _, p := range lab.svc.Status(context.Background()).Platforms {
		if want := p.Platform == ports.DevicePlatformIOS; p.CanCreate != want {
			t.Errorf("%s CanCreate = %v, want %v", p.Platform, p.CanCreate, want)
		}
	}

	listsOnly := newAvailable(Config{DataDir: t.TempDir(), Provider: lab.p.fakeProvider})
	t.Cleanup(func() { _ = listsOnly.Shutdown() })
	for _, p := range listsOnly.Status(context.Background()).Platforms {
		if p.CanCreate {
			t.Errorf("%s CanCreate is set for a provider that makes none", p.Platform)
		}
	}
}

package devices

import (
	"context"
	"os"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// storeProvider is a makerProvider that can also say what every device takes
// on disk and delete it.
type storeProvider struct {
	*makerProvider
	failed   map[ports.DevicePlatform]string
	onDelete func()
	removed  []string
}

func (p *storeProvider) StoredDevices(context.Context) ([]ports.StoredDevice, map[ports.DevicePlatform]string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var stored []ports.StoredDevice
	for _, d := range p.devices {
		if !d.Physical && p.failed[d.Platform] == "" {
			stored = append(stored, ports.StoredDevice{Platform: d.Platform, ID: d.ID, Name: d.Name, Version: "1", Bytes: 1000, Booted: d.Booted, UsedAt: p.usedAt[d.ID]})
		}
	}
	return stored, p.failed
}

func (p *storeProvider) DeleteStored(ctx context.Context, platform ports.DevicePlatform, id string) error {
	if p.onDelete != nil {
		p.onDelete()
	}
	stored, _ := p.StoredDevices(ctx)
	i := slices.IndexFunc(stored, func(d ports.StoredDevice) bool { return d.Platform == platform && d.ID == id })
	switch {
	case i < 0:
		return ports.ErrStoredDeviceGone
	case stored[i].Booted:
		return ports.ErrStoredDeviceRunning
	case p.deleteErr != nil:
		return p.deleteErr
	}
	p.removeDevice(id)
	p.removed = append(p.removed, id)
	return nil
}

func newUsageLab(t *testing.T, devices ...ports.DeviceInfo) (*madeLab, *storeProvider) {
	t.Helper()
	lab := newMadeLab(t, devices...)
	store := &storeProvider{makerProvider: lab.p}
	lab.provider = store
	lab.start()
	return lab, store
}

func storageItem(t *testing.T, svc *Service, id string) StorageItem {
	t.Helper()
	items := svc.Storage(context.Background()).Items
	i := slices.IndexFunc(items, func(item StorageItem) bool { return item.ID == id })
	if i < 0 {
		t.Fatalf("%s is not in %+v", id, items)
	}
	return items[i]
}

func TestStorageMarksHeldAsleepDeviceInUse(t *testing.T) {
	running := simulator("B")
	running.Booted = true
	lab, store := newUsageLab(t, simulator("A"), running, simulator("C"))
	lab.open("s1", OpenRequest{DeviceID: "A", Platform: ports.DevicePlatformIOS})
	lab.svc.mu.Lock()
	for sl, lease := range lab.svc.leases {
		lease.Suspended = true
		lab.svc.leases[sl] = lease
	}
	lab.svc.mu.Unlock()
	store.mu.Lock()
	for i := range store.devices {
		store.devices[i].Booted = store.devices[i].ID == "B"
	}
	store.mu.Unlock()
	if got := storageItem(t, lab.svc, "A"); got.State != StorageInUse || got.Session != "s1" || got.Kind != StorageSimulator || got.Bytes != 1000 {
		t.Errorf("held, asleep: %+v", got)
	}
	if got := storageItem(t, lab.svc, "B"); got.State != StorageRunning || got.Session != "" {
		t.Errorf("running: %+v", got)
	}
	if got := storageItem(t, lab.svc, "C"); got.State != StorageFree {
		t.Errorf("off: %+v", got)
	}
	for _, id := range []string{"A", "B"} {
		if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, id); errorCode(err) != codeStorageInUse {
			t.Errorf("delete %s: %v", id, err)
		}
	}
	if len(store.removed) != 0 {
		t.Fatalf("deleted %v", store.removed)
	}
}

func TestStorageShowsWhenAMadeDeviceGoes(t *testing.T) {
	lab, _ := newUsageLab(t)
	id := lab.open("s1", OpenRequest{Own: true}).Device.ID
	if got := storageItem(t, lab.svc, id); got.DeletesAt != nil || got.Session != "s1" {
		t.Fatalf("while its session is open: %+v", got)
	}
	lab.end("s1")
	ended := lab.now
	if got := storageItem(t, lab.svc, id); got.DeletesAt == nil || !got.DeletesAt.Equal(ended.Add(keepMadeFor)) || got.Session != "s1" {
		t.Fatalf("after its session ended: %+v", got)
	}
	used := ended.Add(5 * time.Hour)
	lab.p.usedAt[id] = used
	if got := storageItem(t, lab.svc, id); got.DeletesAt == nil || !got.DeletesAt.Equal(used.Add(keepMadeFor)) {
		t.Fatalf("used after that: %+v", got)
	}
}

func TestStorageWorksWithDeviceSupportOff(t *testing.T) {
	lab, store := newUsageLab(t, simulator("A"))
	if err := os.Remove(markerPath(lab.dir)); err != nil {
		t.Fatal(err)
	}
	store.failed = map[ports.DevicePlatform]string{ports.DevicePlatformAndroid: "no process list"}
	got := lab.svc.Storage(context.Background())
	if len(got.Items) != 1 || got.FreeBytes != lab.free || got.TotalBytes != labDisk || got.Errors[StorageEmulator] != "no process list" {
		t.Fatalf("got %+v", got)
	}
	if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, "A"); err != nil || !slices.Equal(store.removed, []string{"A"}) {
		t.Fatalf("err %v, deleted %v", err, store.removed)
	}
}

func TestDeleteStorageRefusesADeviceTakenMeanwhile(t *testing.T) {
	lab, store := newUsageLab(t, simulator("A"), simulator("B"))
	storageItem(t, lab.svc, "A")
	lab.open("s1", OpenRequest{DeviceID: "A", Platform: ports.DevicePlatformIOS})
	if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, "A"); errorCode(err) != codeStorageInUse {
		t.Errorf("taken by a session: %v", err)
	}
	// Started from Xcode after the checks.
	store.onDelete = func() {
		store.mu.Lock()
		defer store.mu.Unlock()
		store.devices[1].Booted = true
	}
	if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, "B"); errorCode(err) != codeStorageInUse {
		t.Errorf("started meanwhile: %v", err)
	}
	if len(store.removed) != 0 {
		t.Fatalf("deleted %v", store.removed)
	}
}

func TestDeleteStorageRefusesDuringAnOpen(t *testing.T) {
	lab, store := newUsageLab(t, simulator("A"))
	var opened, deleted error
	var wg sync.WaitGroup
	wg.Go(func() {
		_, opened = lab.svc.Open(context.Background(), "s1", OpenRequest{DeviceID: "A", Platform: ports.DevicePlatformIOS})
	})
	wg.Go(func() { deleted = lab.svc.DeleteStorage(context.Background(), StorageSimulator, "A") })
	wg.Wait()
	if (opened == nil) == (deleted == nil) {
		t.Fatalf("open: %v, delete: %v; want exactly one to win", opened, deleted)
	}
	if deleted != nil && len(store.removed) != 0 {
		t.Fatalf("refused, yet deleted %v", store.removed)
	}
}

func TestDeleteStorageRecordsAMadeDevice(t *testing.T) {
	lab, _ := newUsageLab(t)
	id := lab.open("s1", OpenRequest{Model: "iPhone Duo"}).Device.ID
	lab.end("s1")
	if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, id); err != nil {
		t.Fatal(err)
	}
	lab.reopen("s1")
	if again := lab.open("s1", OpenRequest{}); again.Device.ID == id || again.Device.Name != "iPhone Duo (s1)" {
		t.Fatalf("back in the session got %+v, want another iPhone Duo", again.Device)
	}
}

func TestDeleteStorageOfAGoneItemSucceeds(t *testing.T) {
	lab, store := newUsageLab(t, simulator("A"))
	if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, "GONE"); err != nil {
		t.Fatal(err)
	}
	store.deleteErr = errors.New("simctl: disk error")
	if err := lab.svc.DeleteStorage(context.Background(), StorageSimulator, "A"); errorCode(err) != codeStorageFailed {
		t.Fatalf("err = %v", err)
	}
}

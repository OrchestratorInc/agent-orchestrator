package local

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	simsCommand = "xcrun simctl list devices -j"
	watchUDID   = "A1B2C3D4-8553-4680-A2FA-0AEC7590B789"
	twoSims     = `{"devices":{
 "com.apple.CoreSimulator.SimRuntime.iOS-27-1":[{"udid":"` + testUDID + `","name":"iPhone Duo","state":"Booted","isAvailable":true,"dataPathSize":4661264384,"logPathSize":438272,"lastUsedAt":"2026-12-23T13:37:17Z"}],
 "com.apple.CoreSimulator.SimRuntime.watchOS-11-0":[{"udid":"` + watchUDID + `","name":"Old Watch","state":"Shutdown","isAvailable":false,"dataPathSize":1000}]}}`
	pixelRunning = "  77 Wed Dec 23 10:00:00 2026 /sdk/emulator/qemu/qemu-system-aarch64 -avd Pixel_9 -port 5554\n"
)

func withSimulators(t *testing.T, box *toolbox) *Provider {
	t.Helper()
	p := newMaker(t, box)
	if err := os.MkdirAll(p.DeviceStorageDir(ports.DevicePlatformIOS), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func addAVD(t *testing.T, name, config string) string {
	t.Helper()
	dir := filepath.Join(os.Getenv("ANDROID_AVD_HOME"), name)
	writeTestFile(t, dir+".ini", "target=android-35\n")
	writeTestFile(t, dir+".avd/config.ini", config)
	return dir + ".avd"
}

func ranDelete(box *toolbox) bool {
	return slices.ContainsFunc(box.ran, func(l string) bool { return strings.Contains(l, "delete") })
}

func TestStoredSimulatorsUseSimctlSizes(t *testing.T) {
	p := withSimulators(t, &toolbox{answers: map[string]string{simsCommand: twoSims}})
	got, failed := p.StoredDevices(context.Background())
	slices.SortFunc(got, func(a, b ports.StoredDevice) int { return int(b.Bytes - a.Bytes) })
	want := []ports.StoredDevice{
		{Platform: ports.DevicePlatformIOS, ID: testUDID, Name: "iPhone Duo", Version: "iOS 27.1", Bytes: 4661264384 + 438272, Booted: true, UsedAt: time.Date(2026, 12, 23, 13, 37, 17, 0, time.UTC)},
		{Platform: ports.DevicePlatformIOS, ID: watchUDID, Name: "Old Watch", Version: "watchOS 11.0", Bytes: 1000},
	}
	if !slices.Equal(got, want) || len(failed) != 0 {
		t.Fatalf("got %+v, %v; want %+v", got, failed, want)
	}
}

func TestStoredEmulatorsCountBlocksNotLength(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows reports no blocks")
	}
	p := newMaker(t, &toolbox{answers: map[string]string{"ps ": pixelRunning}})
	dir := addAVD(t, "Pixel_9", "avd.ini.displayname=Pixel 9 (demo-1)\n")
	addAVD(t, "Old_Tablet", "hw.ramSize=2G\n")
	writeTestFile(t, filepath.Join(os.Getenv("ANDROID_AVD_HOME"), "Moved.ini"), "target=android-35\n")
	sparse, err := os.Create(filepath.Join(dir, "userdata.img"))
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(sparse.Truncate(6<<30), sparse.Close()); err != nil {
		t.Fatal(err)
	}
	got, failed := p.StoredDevices(context.Background())
	if len(got) != 2 || len(failed) != 0 {
		t.Fatalf("got %+v, %v; want the two emulators with a folder", got, failed)
	}
	slices.SortFunc(got, func(a, b ports.StoredDevice) int { return strings.Compare(b.ID, a.ID) })
	pixel, tablet := got[0], got[1]
	if pixel.ID != "Pixel_9" || pixel.Name != "Pixel 9 (demo-1)" || pixel.Version != "API 35" || !pixel.Booted || pixel.UsedAt.IsZero() {
		t.Errorf("pixel = %+v", pixel)
	}
	if pixel.Bytes <= 0 || pixel.Bytes >= 1<<30 {
		t.Errorf("a 6 GB file with nothing in it counts as %d bytes", pixel.Bytes)
	}
	if tablet.Name != "Old Tablet" || tablet.Booted {
		t.Errorf("tablet = %+v", tablet)
	}
}

func TestStoredOnePlatformFailingKeepsTheOther(t *testing.T) {
	p := withSimulators(t, &toolbox{answers: map[string]string{simsCommand: "no Xcode", "ps ": ""}, fails: map[string]bool{simsCommand: true}})
	addAVD(t, "Pixel_9", "")
	got, failed := p.StoredDevices(context.Background())
	if len(got) != 1 || got[0].ID != "Pixel_9" || failed[ports.DevicePlatformIOS] == "" || len(failed) != 1 {
		t.Fatalf("got %+v, %v", got, failed)
	}

	p = withSimulators(t, &toolbox{answers: map[string]string{simsCommand: twoSims}})
	addAVD(t, "Pixel_9", "")
	got, failed = p.StoredDevices(context.Background())
	if len(got) != 2 || failed[ports.DevicePlatformAndroid] == "" {
		t.Fatalf("without a process list got %+v, %v; want only simulators", got, failed)
	}
}

func TestStoredAsksNothingOnAMachineWithoutDevices(t *testing.T) {
	box := &toolbox{}
	got, failed := newMaker(t, box).StoredDevices(context.Background())
	if len(got) != 0 || len(failed) != 0 || len(box.ran) != 0 {
		t.Fatalf("got %+v, %v, ran %v", got, failed, box.ran)
	}
}

func TestDeleteStoredRefusesRunning(t *testing.T) {
	box := &toolbox{answers: map[string]string{simsCommand: twoSims, "xcrun simctl delete": "", "ps ": pixelRunning, "avdmanager delete": ""}}
	p := withSimulators(t, box)
	addAVD(t, "Pixel_9", "")
	for platform, id := range map[ports.DevicePlatform]string{ports.DevicePlatformIOS: testUDID, ports.DevicePlatformAndroid: "Pixel_9"} {
		if err := p.DeleteStored(context.Background(), platform, id); !errors.Is(err, ports.ErrStoredDeviceRunning) {
			t.Errorf("%s: err = %v", id, err)
		}
	}
	if ranDelete(box) {
		t.Fatalf("ran %v", box.ran)
	}
	if err := p.DeleteStored(context.Background(), ports.DevicePlatformIOS, watchUDID); err != nil || !slices.Contains(box.ran, "xcrun simctl delete "+watchUDID) {
		t.Fatalf("err %v, ran %v", err, box.ran)
	}
}

func TestDeleteStoredRefusesUnknownID(t *testing.T) {
	box := &toolbox{answers: map[string]string{simsCommand: twoSims, "xcrun simctl delete": "", "ps ": "", "avdmanager delete": ""}}
	p := withSimulators(t, box)
	addAVD(t, "Pixel_9", "")
	for _, platform := range []ports.DevicePlatform{ports.DevicePlatformIOS, ports.DevicePlatformAndroid} {
		for _, id := range []string{"", "all", "unavailable", "../x", "Pixel_9.avd", "Pixel_1"} {
			if err := p.DeleteStored(context.Background(), platform, id); !errors.Is(err, ports.ErrStoredDeviceGone) {
				t.Errorf("%s %q: err = %v", platform, id, err)
			}
		}
	}
	if ranDelete(box) {
		t.Fatalf("ran %v", box.ran)
	}
}

// Android Studio does not install avdmanager on its own.
func TestDeleteStoredWithoutAvdmanager(t *testing.T) {
	box := &toolbox{answers: map[string]string{"ps ": ""}}
	p := newMaker(t, box)
	if err := os.Remove(avdmanagerPath(androidSDK())); err != nil {
		t.Fatal(err)
	}
	gone, kept := addAVD(t, "Pixel_9", ""), addAVD(t, "Pixel_9_Pro", "")
	if err := p.DeleteStored(context.Background(), ports.DevicePlatformAndroid, "Pixel_9"); err != nil {
		t.Fatal(err)
	}
	if avdExists("Pixel_9") {
		t.Errorf("%s was left behind", gone)
	}
	if _, err := os.Stat(filepath.Join(kept, "config.ini")); err != nil {
		t.Errorf("the other emulator: %v", err)
	}
}

package local

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/diskusage"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type simulator struct {
	Runtime      string `json:"-"`
	UDID         string `json:"udid"`
	Name         string `json:"name"`
	State        string `json:"state"`
	LastUsedAt   string `json:"lastUsedAt"`
	DataPathSize int64  `json:"dataPathSize"`
	LogPathSize  int64  `json:"logPathSize"`
}

func (s simulator) booted() bool { return s.State != "Shutdown" }

// usedAt is the later of its last start, which is what simctl reports, and
// the last change of a file that is written as it stops.
func (s simulator) usedAt(dir string) time.Time {
	at, _ := time.Parse(time.RFC3339, s.LastUsedAt)
	if info, err := os.Stat(filepath.Join(dir, s.UDID, "device.plist")); err == nil && info.ModTime().After(at) {
		return info.ModTime()
	}
	return at
}

// simulators lists all of them, not only the available: one whose iOS version
// was removed is still there.
func (p *Provider) simulators(ctx context.Context) ([]simulator, error) {
	out, err := p.run(ctx, "xcrun", "simctl", "list", "devices", "-j")
	if err != nil {
		return nil, errors.Errorf("simctl list devices: %w: %s", err, lastLines(string(out), 3))
	}
	var parsed struct {
		Devices map[string][]simulator `json:"devices"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return nil, errors.Errorf("simctl list devices: %w", err)
	}
	var all []simulator
	for runtimeID, sims := range parsed.Devices {
		for _, sim := range sims {
			sim.Runtime = runtimeID
			all = append(all, sim)
		}
	}
	return all, nil
}

// StoredDevices implements ports.DeviceStore. A platform with no device folder
// is left out: asking xcrun on a Mac without Xcode offers to install it.
func (p *Provider) StoredDevices(ctx context.Context) ([]ports.StoredDevice, map[ports.DevicePlatform]string) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	failed := map[ports.DevicePlatform]string{}
	var devices []ports.StoredDevice
	for platform, list := range map[ports.DevicePlatform]func(context.Context, string) ([]ports.StoredDevice, error){
		ports.DevicePlatformIOS:     p.storedSimulators,
		ports.DevicePlatformAndroid: p.storedEmulators,
	} {
		dir := p.DeviceStorageDir(platform)
		if info, err := os.Stat(dir); err != nil || !info.IsDir() {
			continue
		}
		found, err := list(ctx, dir)
		if err != nil {
			failed[platform] = err.Error()
			continue
		}
		devices = append(devices, found...)
	}
	return devices, failed
}

func (p *Provider) storedSimulators(ctx context.Context, dir string) ([]ports.StoredDevice, error) {
	sims, err := p.simulators(ctx)
	if err != nil {
		return nil, err
	}
	devices := make([]ports.StoredDevice, 0, len(sims))
	for _, sim := range sims {
		devices = append(devices, ports.StoredDevice{
			Platform: ports.DevicePlatformIOS, ID: sim.UDID, Name: sim.Name, Version: simRuntimeName(sim.Runtime),
			Bytes: sim.DataPathSize + sim.LogPathSize, Booted: sim.booted(), UsedAt: sim.usedAt(dir),
		})
	}
	return devices, nil
}

// simRuntimeName turns "com.apple.CoreSimulator.SimRuntime.watchOS-11-0" into
// "watchOS 11.0".
func simRuntimeName(runtimeID string) string {
	system, version, _ := strings.Cut(runtimeID[strings.LastIndex(runtimeID, ".")+1:], "-")
	if system == "xrOS" {
		system = "visionOS"
	}
	return strings.TrimSpace(system + " " + strings.ReplaceAll(version, "-", "."))
}

func (p *Provider) storedEmulators(ctx context.Context, dir string) ([]ports.StoredDevice, error) {
	names, err := avdNames(dir)
	if err != nil || len(names) == 0 {
		return nil, err
	}
	boots := p.emulatorBoots(ctx)
	if boots == nil {
		return nil, errors.New("could not tell which emulators are running")
	}
	devices := make([]ports.StoredDevice, 0, len(names))
	for _, id := range names {
		_, booted := boots[id]
		name, err := avdDisplayName(avdDir(id))
		if err != nil {
			name = strings.ReplaceAll(id, "_", " ")
		}
		bytes, err := diskusage.Dir(ctx, avdDir(id))
		if err != nil {
			return nil, errors.Errorf("measure emulator %s: %w", id, err)
		}
		devices = append(devices, ports.StoredDevice{
			Platform: ports.DevicePlatformAndroid, ID: id, Name: name, Version: avdVersion(id),
			Bytes: bytes, Booted: booted, UsedAt: avdUsedAt(id),
		})
	}
	return devices, nil
}

// avdNames are the emulators whose data is in dir. None when it does not exist.
func avdNames(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, errors.Errorf("list emulators: %w", err)
	}
	var names []string
	for _, entry := range entries {
		name, ok := strings.CutSuffix(entry.Name(), ".ini")
		if !ok || name == "" || notAVDName.MatchString(name) {
			continue
		}
		if info, err := os.Lstat(avdDir(name)); err == nil && info.IsDir() {
			names = append(names, name)
		}
	}
	return names, nil
}

func avdUsedAt(name string) time.Time {
	var at time.Time
	entries, _ := os.ReadDir(avdDir(name))
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && info.ModTime().After(at) {
			at = info.ModTime()
		}
	}
	return at
}

// DeleteStored implements ports.DeviceStore.
func (p *Provider) DeleteStored(ctx context.Context, platform ports.DevicePlatform, id string) error {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	listed, booted, err := p.findStored(ctx, platform, id)
	if err != nil {
		return err
	}
	if booted {
		return ports.ErrStoredDeviceRunning
	}
	return p.deleteDevice(ctx, platform, listed)
}

// findStored looks a device up and returns its id as this machine lists it, so
// that no path is made from the id asked for.
func (p *Provider) findStored(ctx context.Context, platform ports.DevicePlatform, id string) (listed string, booted bool, err error) {
	if platform == ports.DevicePlatformAndroid {
		names, err := avdNames(avdHome())
		if err != nil {
			return "", false, err
		}
		i := slices.Index(names, id)
		if i < 0 {
			return "", false, ports.ErrStoredDeviceGone
		}
		boots := p.emulatorBoots(ctx)
		if boots == nil {
			return "", false, errors.New("could not tell which emulators are running")
		}
		_, booted := boots[names[i]]
		return names[i], booted, nil
	}
	sims, err := p.simulators(ctx)
	if err != nil {
		return "", false, err
	}
	for _, sim := range sims {
		if sim.UDID == id && id != "" {
			return sim.UDID, sim.booted(), nil
		}
	}
	return "", false, ports.ErrStoredDeviceGone
}

func (p *Provider) deleteDevice(ctx context.Context, platform ports.DevicePlatform, id string) error {
	if platform == ports.DevicePlatformAndroid {
		if !executable(avdmanagerPath(androidSDK())) {
			// Its settings file last, so one that fails halfway is still listed.
			if err := os.RemoveAll(avdDir(id)); err != nil {
				return err
			}
			return os.Remove(filepath.Join(avdHome(), id+".ini"))
		}
		tool, args := avdmanager("delete", "avd", "-n", id)
		return p.runTool(ctx, tool, args...)
	}
	if err := p.runTool(ctx, "xcrun", "simctl", "delete", id); err != nil {
		return err
	}
	if home, err := os.UserHomeDir(); err == nil {
		if err := os.RemoveAll(filepath.Join(home, "Library", "Logs", "CoreSimulator", id)); err != nil {
			p.log.Debug("remove a deleted simulator's logs", "device", id, "err", err)
		}
	}
	return nil
}

package local

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// tokenFile, in an emulator's folder, holds its MadeDevice.Token.
const tokenFile = "orchestrator-made.txt"

const displayNameKey = "avd.ini.displayname"

var (
	udidPattern       = regexp.MustCompile(`[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}`)
	regularIPhone     = regexp.MustCompile(`^iPhone (\d+)( Pro)?$`)
	regularPixel      = regexp.MustCompile(`^pixel_(\d+)$`)
	androidImageLevel = regexp.MustCompile(`^android-(\d+)(?:\.(\d+))?`)
	avdProfile        = regexp.MustCompile(`^id: \d+ or "([^"]+)"`)
	notAVDName        = regexp.MustCompile(`[^A-Za-z0-9._-]+`)
)

// phoneImageTags are the Android images phones run, best first. The others are
// for watches, TVs, cars, glasses and desktops.
var phoneImageTags = []string{"google_apis", "google_apis_playstore", "default", "google_apis_ps16k", "google_apis_playstore_ps16k"}

// ResolveModel implements ports.DeviceMaker.
func (p *Provider) ResolveModel(ctx context.Context, platform ports.DevicePlatform, model string) (ports.DeviceSpec, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	model = strings.TrimSpace(model)
	if platform == ports.DevicePlatformIOS {
		return p.resolveIOS(ctx, model)
	}
	return p.resolveAndroid(ctx, model)
}

func (p *Provider) resolveIOS(ctx context.Context, model string) (ports.DeviceSpec, error) {
	out, err := p.run(ctx, "xcrun", "simctl", "list", "runtimes", "-j")
	if err != nil {
		return ports.DeviceSpec{}, errors.Errorf("simctl list runtimes: %w: %s", err, lastLines(string(out), 3))
	}
	var parsed struct {
		Runtimes []struct {
			Identifier  string `json:"identifier"`
			IsAvailable bool   `json:"isAvailable"`
			Models      []struct {
				Name       string `json:"name"`
				Identifier string `json:"identifier"`
			} `json:"supportedDeviceTypes"`
		} `json:"runtimes"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return ports.DeviceSpec{}, errors.Errorf("simctl list runtimes: %w", err)
	}
	// rank orders the candidates: newest iOS, then for a pick without a model
	// the newest phone, its Pro first.
	var best ports.DeviceSpec
	var bestRank []int
	var known []string
	for _, r := range parsed.Runtimes {
		version, ok := iosRuntimeVersion(r.Identifier)
		if !ok || !r.IsAvailable {
			continue
		}
		for _, m := range r.Models {
			known = append(known, m.Name)
			rank := versionNumbers(strings.TrimPrefix(version, "iOS "))
			if model == "" {
				match := regularIPhone.FindStringSubmatch(m.Name)
				if match == nil {
					continue
				}
				number, _ := strconv.Atoi(match[1])
				rank = append(rank, number, len(match[2]))
			} else if !strings.EqualFold(m.Name, model) {
				continue
			}
			if bestRank == nil || slices.Compare(rank, bestRank) > 0 {
				bestRank = rank
				best = ports.DeviceSpec{Platform: ports.DevicePlatformIOS, Model: m.Name, ModelID: m.Identifier, Image: r.Identifier, Version: version}
			}
		}
	}
	switch {
	case bestRank != nil:
		return best, nil
	case model != "" && len(known) > 0:
		return ports.DeviceSpec{}, unknownModel(model, known)
	}
	return ports.DeviceSpec{}, &ports.DeviceMakeError{Code: ports.DeviceRuntimeMissing, Message: "No iOS version for an iPhone simulator is installed. Install one in Xcode (Settings → Components)."}
}

func (p *Provider) resolveAndroid(ctx context.Context, model string) (ports.DeviceSpec, error) {
	sdk := androidSDK()
	image, version := phoneImage(sdk)
	if image == "" {
		return ports.DeviceSpec{}, &ports.DeviceMakeError{Code: ports.DeviceRuntimeMissing, Message: "No Android phone system image is installed. Install one in Android Studio (SDK Manager → SDK Platforms → Show Package Details)."}
	}
	out, err := p.run(ctx, avdmanagerPath(sdk), "list", "device")
	if err != nil {
		return ports.DeviceSpec{}, errors.Errorf("avdmanager list device: %w: %s", err, lastLines(string(out), 3))
	}
	type profile struct{ id, name, tag string }
	var profiles []profile
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if m := avdProfile.FindStringSubmatch(line); m != nil {
			profiles = append(profiles, profile{id: m[1]})
			continue
		}
		if len(profiles) == 0 {
			continue
		}
		last := &profiles[len(profiles)-1]
		if name, ok := strings.CutPrefix(line, "Name:"); ok {
			last.name = strings.TrimSpace(name)
		} else if tag, ok := strings.CutPrefix(line, "Tag :"); ok {
			last.tag = strings.TrimSpace(tag)
		}
	}
	var best profile
	bestNumber := -1
	var known []string
	for _, d := range profiles {
		if d.tag != "" || d.name == "" {
			continue
		}
		known = append(known, d.name)
		if model != "" {
			if strings.EqualFold(d.name, model) || strings.EqualFold(d.id, model) {
				best, bestNumber = d, 0
				break
			}
			continue
		}
		if m := regularPixel.FindStringSubmatch(d.id); m != nil {
			if number, _ := strconv.Atoi(m[1]); number > bestNumber {
				best, bestNumber = d, number
			}
		}
	}
	if bestNumber < 0 {
		if model == "" {
			model = "Pixel"
		}
		return ports.DeviceSpec{}, unknownModel(model, known)
	}
	return ports.DeviceSpec{Platform: ports.DevicePlatformAndroid, Model: best.name, ModelID: best.id, Image: image, Version: version}, nil
}

func unknownModel(model string, known []string) error {
	var names []string
	for _, name := range known {
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return &ports.DeviceMakeError{Code: ports.DeviceModelUnknown, Message: "No " + model + " can be made on this machine. Available models: " + strings.Join(names, ", ") + "."}
}

// phoneImage finds the newest installed Android phone image this machine's
// processor runs, as avdmanager names it, and its API version. An image folder
// without a system.img is a download that never finished.
func phoneImage(sdk string) (image, version string) {
	found, _ := filepath.Glob(filepath.Join(sdk, "system-images", "android-*", "*", hostABI(), "system.img"))
	var bestRank []int
	for _, path := range found {
		abi := filepath.Dir(path)
		tag := filepath.Dir(abi)
		level := filepath.Dir(tag)
		m := androidImageLevel.FindStringSubmatch(filepath.Base(level))
		preference := slices.Index(phoneImageTags, filepath.Base(tag))
		if m == nil || preference < 0 {
			continue
		}
		major, _ := strconv.Atoi(m[1])
		minor, _ := strconv.Atoi(m[2])
		rank := []int{major, minor, -preference}
		if bestRank == nil || slices.Compare(rank, bestRank) > 0 {
			bestRank = rank
			image = strings.Join([]string{"system-images", filepath.Base(level), filepath.Base(tag), filepath.Base(abi)}, ";")
			version = "API " + strings.TrimPrefix(filepath.Base(level), "android-")
		}
	}
	return image, version
}

func hostABI() string {
	if runtime.GOARCH == "amd64" {
		return "x86_64"
	}
	return "arm64-v8a"
}

func versionNumbers(version string) []int {
	numbers := make([]int, 2)
	for i, part := range strings.SplitN(version, ".", 3) {
		if i < len(numbers) {
			numbers[i], _ = strconv.Atoi(part)
		}
	}
	return numbers
}

// DeviceStorageDir implements ports.DeviceMaker.
func (p *Provider) DeviceStorageDir(platform ports.DevicePlatform) string {
	if platform == ports.DevicePlatformAndroid {
		return avdHome()
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, "Library", "Developer", "CoreSimulator", "Devices")
}

// MakeDevice implements ports.DeviceMaker.
func (p *Provider) MakeDevice(ctx context.Context, spec ports.DeviceSpec, owner string) (ports.MadeDevice, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	made := ports.MadeDevice{Platform: spec.Platform, Name: spec.Model + " (" + owner + ")", Model: spec.Model, ModelID: spec.ModelID, Version: spec.Version}
	if spec.Platform == ports.DevicePlatformAndroid {
		return p.makeEmulator(ctx, spec, made, owner)
	}
	out, err := p.run(ctx, "xcrun", "simctl", "create", made.Name, spec.ModelID, spec.Image)
	if err != nil {
		return ports.MadeDevice{}, errors.Errorf("simctl create: %w: %s", err, lastLines(string(out), 3))
	}
	if made.ID = udidPattern.FindString(string(out)); made.ID == "" {
		return ports.MadeDevice{}, errors.Errorf("simctl create named no device: %s", lastLines(string(out), 3))
	}
	return made, nil
}

func (p *Provider) makeEmulator(ctx context.Context, spec ports.DeviceSpec, made ports.MadeDevice, owner string) (ports.MadeDevice, error) {
	token, err := randomToken()
	if err != nil {
		return ports.MadeDevice{}, err
	}
	made.Token = token
	name := notAVDName.ReplaceAllString(strings.ReplaceAll(spec.Model, " ", "_")+"_"+owner, "-")
	base := strings.Trim(strings.ReplaceAll(name, "..", "-"), "-")
	made.ID = base
	for n := 2; avdExists(made.ID); n++ {
		made.ID = base + "_" + strconv.Itoa(n)
	}
	// avdmanager passes over an ANDROID_AVD_HOME that is not there.
	if err := os.MkdirAll(avdHome(), 0o750); err != nil {
		return ports.MadeDevice{}, errors.Errorf("make the emulator folder: %w", err)
	}
	// Without --force, so a name taken since is an error rather than that
	// emulator's data.
	tool, args := avdmanager("create", "avd", "-n", made.ID, "-k", spec.Image, "-d", spec.ModelID)
	out, err := p.run(ctx, tool, args...)
	if err != nil {
		return ports.MadeDevice{}, errors.Errorf("avdmanager create avd: %w: %s", err, lastLines(string(out), 3))
	}
	if err := finishEmulator(made); err != nil {
		tool, args := avdmanager("delete", "avd", "-n", made.ID)
		if out, undo := p.run(ctx, tool, args...); undo != nil {
			p.log.Warn("remove an emulator that could not be set up", "avd", made.ID, "err", undo, "output", lastLines(string(out), 3))
		}
		return ports.MadeDevice{}, errors.Errorf("set up emulator %s: %w", made.ID, err)
	}
	return made, nil
}

// finishEmulator writes the token, and the settings Android Studio gives the
// emulators it makes but avdmanager does not: the host's keyboard and GPU.
func finishEmulator(made ports.MadeDevice) error {
	dir := avdDir(made.ID)
	path := filepath.Join(dir, "config.ini")
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	settings := [][2]string{{displayNameKey, made.Name}, {"hw.keyboard", "yes"}, {"hw.gpu.enabled", "yes"}}
	lines := slices.DeleteFunc(strings.Split(strings.TrimRight(string(raw), "\n"), "\n"), func(line string) bool {
		key, _, _ := strings.Cut(line, "=")
		return slices.ContainsFunc(settings, func(s [2]string) bool { return strings.TrimSpace(key) == s[0] })
	})
	for _, s := range settings {
		lines = append(lines, s[0]+"="+s[1])
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, tokenFile), []byte(made.Token+"\n"), 0o600)
}

func avdDir(name string) string { return filepath.Join(avdHome(), name+".avd") }

func avdExists(name string) bool {
	for _, path := range []string{avdDir(name), filepath.Join(avdHome(), name+".ini")} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return true
		}
	}
	return false
}

// InspectMade implements ports.DeviceMaker.
func (p *Provider) InspectMade(ctx context.Context, made ports.MadeDevice) (ports.MadeDeviceState, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	if made.Platform == ports.DevicePlatformAndroid {
		return p.inspectEmulator(ctx, made)
	}
	if udidPattern.FindString(made.ID) != made.ID || made.ID == "" {
		return ports.MadeDeviceState{}, errors.Errorf("%q is not a simulator id", made.ID)
	}
	// All of them, not only the available: one whose iOS version was removed
	// is still there.
	out, err := p.run(ctx, "xcrun", "simctl", "list", "devices", "-j")
	if err != nil {
		return ports.MadeDeviceState{}, errors.Errorf("simctl list devices: %w: %s", err, lastLines(string(out), 3))
	}
	var parsed struct {
		Devices map[string][]struct {
			UDID       string `json:"udid"`
			Name       string `json:"name"`
			State      string `json:"state"`
			LastUsedAt string `json:"lastUsedAt"`
		} `json:"devices"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return ports.MadeDeviceState{}, errors.Errorf("simctl list devices: %w", err)
	}
	dir := filepath.Join(p.DeviceStorageDir(ports.DevicePlatformIOS), made.ID)
	for _, sims := range parsed.Devices {
		for _, sim := range sims {
			if sim.UDID != made.ID {
				continue
			}
			state := ports.MadeDeviceState{Present: true, Ours: sim.Name == made.Name, Booted: sim.State != "Shutdown"}
			state.UsedAt, _ = time.Parse(time.RFC3339, sim.LastUsedAt)
			// lastUsedAt is its last start; this file changes as it stops.
			if info, err := os.Stat(filepath.Join(dir, "device.plist")); err == nil && info.ModTime().After(state.UsedAt) {
				state.UsedAt = info.ModTime()
			}
			return state, nil
		}
	}
	if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
		return ports.MadeDeviceState{}, errors.Errorf("simctl does not list %s, but its data is still there", made.ID)
	}
	return ports.MadeDeviceState{}, nil
}

func (p *Provider) inspectEmulator(ctx context.Context, made ports.MadeDevice) (ports.MadeDeviceState, error) {
	if made.ID == "" || notAVDName.MatchString(made.ID) || avdHome() == "" {
		return ports.MadeDeviceState{}, errors.Errorf("%q is not an emulator name", made.ID)
	}
	if !avdExists(made.ID) {
		return ports.MadeDeviceState{}, nil
	}
	dir := avdDir(made.ID)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ports.MadeDeviceState{}, errors.Errorf("read emulator %s: %w", made.ID, err)
	}
	boots := p.emulatorBoots(ctx)
	if boots == nil {
		return ports.MadeDeviceState{}, errors.New("could not tell which emulators are running")
	}
	_, booted := boots[made.ID]
	state := ports.MadeDeviceState{Present: true, Booted: booted}
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && info.ModTime().After(state.UsedAt) {
			state.UsedAt = info.ModTime()
		}
	}
	token, _ := os.ReadFile(filepath.Join(dir, tokenFile))
	if made.Token == "" || strings.TrimSpace(string(token)) != made.Token {
		return state, nil
	}
	name, err := avdDisplayName(dir)
	if err != nil {
		return ports.MadeDeviceState{}, errors.Errorf("read the name of emulator %s: %w", made.ID, err)
	}
	state.Ours = name == made.Name
	return state, nil
}

func avdDisplayName(dir string) (string, error) {
	config, err := os.ReadFile(filepath.Join(dir, "config.ini"))
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(config), "\n") {
		if key, value, _ := strings.Cut(line, "="); strings.TrimSpace(key) == displayNameKey {
			return strings.TrimSpace(value), nil
		}
	}
	return "", errors.New("its settings have none")
}

// avdmanager is the avdmanager command, made to use the folder the emulator
// reads: it follows ANDROID_USER_HOME, which the emulator ignores.
func avdmanager(args ...string) (name string, all []string) {
	tool := avdmanagerPath(androidSDK())
	if os.Getenv("ANDROID_USER_HOME") == "" || os.Getenv("ANDROID_AVD_HOME") != "" {
		return tool, args
	}
	return "env", append([]string{"ANDROID_AVD_HOME=" + avdHome(), tool}, args...)
}

// DeleteMade implements ports.DeviceMaker.
func (p *Provider) DeleteMade(ctx context.Context, made ports.MadeDevice) error {
	state, err := p.InspectMade(ctx, made)
	if err != nil {
		return err
	}
	if !state.Present || !state.Ours || state.Booted {
		return errors.Errorf("%s is not a switched-off device Orchestrator made", made.ID)
	}
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	if made.Platform == ports.DevicePlatformAndroid {
		tool, args := avdmanager("delete", "avd", "-n", made.ID)
		return p.runTool(ctx, tool, args...)
	}
	if err := p.runTool(ctx, "xcrun", "simctl", "delete", made.ID); err != nil {
		return err
	}
	if home, err := os.UserHomeDir(); err == nil {
		if err := os.RemoveAll(filepath.Join(home, "Library", "Logs", "CoreSimulator", made.ID)); err != nil {
			p.log.Debug("remove a deleted simulator's logs", "device", made.ID, "err", err)
		}
	}
	return nil
}

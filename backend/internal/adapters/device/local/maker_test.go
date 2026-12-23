package local

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const testUDID = "F3C9970E-8553-4680-A2FA-0AEC7590B789"

// toolbox answers the command lines a test expects and records each one run.
type toolbox struct {
	answers map[string]string
	fails   map[string]bool
	ran     []string
	onRun   func(line string)
}

func (b *toolbox) run(_ context.Context, name string, args ...string) ([]byte, error) {
	line := filepath.Base(name) + " " + strings.Join(args, " ")
	b.ran = append(b.ran, line)
	if b.onRun != nil {
		b.onRun(line)
	}
	for prefix, out := range b.answers {
		if strings.HasPrefix(line, prefix) {
			if b.fails[prefix] {
				return []byte(out), errors.New("exit status 1")
			}
			return []byte(out), nil
		}
	}
	return nil, errors.New("unexpected command: " + line)
}

func newMaker(t *testing.T, box *toolbox) *Provider {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ANDROID_AVD_HOME", filepath.Join(home, "avd"))
	sdk := filepath.Join(home, "sdk")
	t.Setenv("ANDROID_HOME", sdk)
	t.Setenv("ANDROID_SDK_ROOT", "")
	for _, tool := range []string{"platform-tools/adb", "emulator/emulator", "cmdline-tools/latest/bin/avdmanager"} {
		writeTestFile(t, filepath.Join(sdk, tool), "")
		if err := os.Chmod(filepath.Join(sdk, tool), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(home, "avd"), 0o755); err != nil {
		t.Fatal(err)
	}
	p := New(Config{DataDir: t.TempDir()})
	p.run = box.run
	return p
}

func writeTestFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func addImage(t *testing.T, image string, complete bool) {
	t.Helper()
	name := "package.xml"
	if complete {
		name = "system.img"
	}
	writeTestFile(t, filepath.Join(os.Getenv("ANDROID_HOME"), "system-images", image, hostABI(), name), "")
}

func makeErrorCode(err error) string {
	var e *ports.DeviceMakeError
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

const runtimesJSON = `{"runtimes":[
 {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-18-2","isAvailable":true,"supportedDeviceTypes":[
  {"name":"iPhone 16","identifier":"t.iPhone-16"}]},
 {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-26-5","isAvailable":true,"supportedDeviceTypes":[
  {"name":"iPhone 9","identifier":"t.iPhone-9"},{"name":"iPhone 17","identifier":"t.iPhone-17"},
  {"name":"iPhone 17 Pro","identifier":"t.iPhone-17-Pro"},{"name":"iPhone 17 Pro Max","identifier":"t.iPhone-17-Pro-Max"},
  {"name":"iPhone 16","identifier":"t.iPhone-16"},{"name":"iPad Pro 13-inch (M5)","identifier":"t.iPad"}]},
 {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-1","isAvailable":true,"supportedDeviceTypes":[
  {"name":"iPhone Duo","identifier":"t.iPhone-Duo"}]},
 {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-28-0","isAvailable":false,"supportedDeviceTypes":[
  {"name":"iPhone 18 Pro","identifier":"t.iPhone-18-Pro"}]},
 {"identifier":"com.apple.CoreSimulator.SimRuntime.watchOS-26-0","isAvailable":true,"supportedDeviceTypes":[
  {"name":"Apple Watch","identifier":"t.watch"}]}]}`

func TestResolveIOSDefaultSkipsRuntimeWithoutRegularPhone(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"xcrun simctl list runtimes -j": runtimesJSON}})
	spec, err := p.ResolveModel(context.Background(), ports.DevicePlatformIOS, "")
	if err != nil {
		t.Fatal(err)
	}
	want := ports.DeviceSpec{Platform: ports.DevicePlatformIOS, Model: "iPhone 17 Pro", ModelID: "t.iPhone-17-Pro", Image: "com.apple.CoreSimulator.SimRuntime.iOS-26-5", Version: "iOS 26.5"}
	if spec != want {
		t.Fatalf("spec = %+v, want %+v", spec, want)
	}
}

func TestResolveIOSNamedModel(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"xcrun simctl list runtimes -j": runtimesJSON}})
	for model, want := range map[string]string{"iphone duo": "iOS 27.1", " iPhone 16 ": "iOS 26.5"} {
		spec, err := p.ResolveModel(context.Background(), ports.DevicePlatformIOS, model)
		if err != nil || spec.Version != want {
			t.Fatalf("%q resolved to %+v, %v; want %s", model, spec, err, want)
		}
	}
}

func TestResolveIOSUnknownModelListsChoices(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"xcrun simctl list runtimes -j": runtimesJSON}})
	_, err := p.ResolveModel(context.Background(), ports.DevicePlatformIOS, "iPhone 99")
	if makeErrorCode(err) != ports.DeviceModelUnknown || !strings.Contains(err.Error(), "iPhone Duo") || strings.Contains(err.Error(), "iPhone 18 Pro") {
		t.Fatalf("err = %v", err)
	}
}

func TestResolveIOSNoRuntime(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"xcrun simctl list runtimes -j": `{"runtimes":[]}`}})
	if _, err := p.ResolveModel(context.Background(), ports.DevicePlatformIOS, ""); makeErrorCode(err) != ports.DeviceRuntimeMissing {
		t.Fatalf("err = %v", err)
	}
}

const avdDevices = `Available devices definitions:
id: 0 or "pixel_8"
    Name: Pixel 8
    OEM : Google
---------
id: 1 or "pixel_9"
    Name: Pixel 9
    OEM : Google
---------
id: 2 or "pixel_9_pro_xl"
    Name: Pixel 9 Pro XL
    OEM : Google
---------
id: 3 or "tv_1080p"
    Name: Television (1080p)
    OEM : Google
    Tag : android-tv
`

func TestResolveAndroidPicksNewestCompleteImage(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"avdmanager list device": avdDevices}})
	addImage(t, "android-9/google_apis", true)
	addImage(t, "android-35/google_apis_playstore", true)
	addImage(t, "android-36/android-wear", true)
	addImage(t, "android-37.0/google_apis_playstore", false)
	spec, err := p.ResolveModel(context.Background(), ports.DevicePlatformAndroid, "")
	if err != nil {
		t.Fatal(err)
	}
	want := ports.DeviceSpec{Platform: ports.DevicePlatformAndroid, Model: "Pixel 9", ModelID: "pixel_9", Image: "system-images;android-35;google_apis_playstore;" + hostABI(), Version: "API 35"}
	if spec != want {
		t.Fatalf("spec = %+v, want %+v", spec, want)
	}
	if spec, err = p.ResolveModel(context.Background(), ports.DevicePlatformAndroid, "pixel 9 pro xl"); err != nil || spec.ModelID != "pixel_9_pro_xl" {
		t.Fatalf("named model resolved to %+v, %v", spec, err)
	}
	if _, err = p.ResolveModel(context.Background(), ports.DevicePlatformAndroid, "Television (1080p)"); makeErrorCode(err) != ports.DeviceModelUnknown {
		t.Fatalf("a TV resolved: %v", err)
	}
}

func TestResolveAndroidNoImage(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"avdmanager list device": avdDevices}})
	if _, err := p.ResolveModel(context.Background(), ports.DevicePlatformAndroid, ""); makeErrorCode(err) != ports.DeviceRuntimeMissing {
		t.Fatalf("err = %v", err)
	}
}

func TestMakeIOSReadsTheNewDevicesID(t *testing.T) {
	box := &toolbox{answers: map[string]string{"xcrun simctl create": "some notice\n" + testUDID + "\n"}}
	p := newMaker(t, box)
	made, err := p.MakeDevice(context.Background(), ports.DeviceSpec{Platform: ports.DevicePlatformIOS, Model: "iPhone Duo", ModelID: "t.duo", Image: "r.27", Version: "iOS 27.1"}, "proj-7")
	if err != nil || made.ID != testUDID || made.Name != "iPhone Duo (proj-7)" {
		t.Fatalf("made %+v, %v", made, err)
	}
	if want := "xcrun simctl create iPhone Duo (proj-7) t.duo r.27"; !slices.Contains(box.ran, want) {
		t.Fatalf("ran %v", box.ran)
	}
}

// avdTools acts out avdmanager's create and delete on the AVD folder.
func avdTools(t *testing.T) *toolbox {
	box := &toolbox{answers: map[string]string{"avdmanager create avd": "", "avdmanager delete avd": "", "ps ": ""}}
	box.onRun = func(line string) {
		words := strings.Fields(line)
		i := slices.Index(words, "-n")
		if i < 0 {
			return
		}
		dir := filepath.Join(os.Getenv("ANDROID_AVD_HOME"), words[i+1])
		switch words[1] {
		case "create":
			writeTestFile(t, dir+".ini", "target=android-35\n")
			writeTestFile(t, dir+".avd/config.ini", "hw.keyboard=no\nhw.ramSize=2G\n")
		case "delete":
			_ = os.Remove(dir + ".ini")
			_ = os.RemoveAll(dir + ".avd")
		}
	}
	return box
}

var pixelSpec = ports.DeviceSpec{Platform: ports.DevicePlatformAndroid, Model: "Pixel 9", ModelID: "pixel_9", Image: "system-images;android-35;google_apis;arm64-v8a", Version: "API 35"}

func TestMakeAndroidWritesCode(t *testing.T) {
	p := newMaker(t, avdTools(t))
	made, err := p.MakeDevice(context.Background(), pixelSpec, "proj/7")
	if err != nil || made.ID != "Pixel_9_proj-7" || made.Name != "Pixel 9 (proj/7)" || made.Token == "" {
		t.Fatalf("made %+v, %v", made, err)
	}
	config, err := os.ReadFile(filepath.Join(avdHome(), made.ID+".avd", "config.ini"))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"hw.keyboard=yes", "hw.gpu.enabled=yes", "hw.ramSize=2G", "avd.ini.displayname=Pixel 9 (proj/7)"} {
		if !strings.Contains(string(config), line+"\n") {
			t.Errorf("config lacks %s:\n%s", line, config)
		}
	}
	if strings.Contains(string(config), "hw.keyboard=no") {
		t.Error("the old keyboard setting is still there")
	}
	state, err := p.InspectMade(context.Background(), made)
	if err != nil || !state.Present || !state.Ours || state.Booted || time.Since(state.UsedAt) > time.Minute {
		t.Fatalf("state %+v, %v", state, err)
	}
	second, err := p.MakeDevice(context.Background(), pixelSpec, "proj/7")
	if err != nil || second.ID != "Pixel_9_proj-7_2" || second.Token == made.Token {
		t.Fatalf("second %+v, %v", second, err)
	}
	outside, err := p.MakeDevice(context.Background(), pixelSpec, "../../7")
	if err != nil || strings.Contains(outside.ID, "..") || filepath.Dir(avdDir(outside.ID)) != filepath.Clean(avdHome()) {
		t.Fatalf("made %+v, %v, want it in %s", outside, err, avdHome())
	}
	if err := p.DeleteMade(context.Background(), made); err != nil {
		t.Fatal(err)
	}
	if state, err := p.InspectMade(context.Background(), made); err != nil || state.Present {
		t.Fatalf("after delete: %+v, %v", state, err)
	}
	if state, err := p.InspectMade(context.Background(), second); err != nil || !state.Ours {
		t.Fatalf("the other emulator changed: %+v, %v", state, err)
	}
}

func TestInspectReusedAVDNameIsNotOurs(t *testing.T) {
	p := newMaker(t, avdTools(t))
	made, err := p.MakeDevice(context.Background(), pixelSpec, "s")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(avdHome(), made.ID+".avd")
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(dir, "config.ini"), "")
	if state, err := p.InspectMade(context.Background(), made); err != nil || !state.Present || state.Ours {
		t.Fatalf("state %+v, %v", state, err)
	}
	if err := p.DeleteMade(context.Background(), made); err == nil {
		t.Fatal("deleted an emulator someone else made")
	}
}

func simList(t *testing.T, name, state, used string) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{"devices": map[string]any{"com.apple.CoreSimulator.SimRuntime.iOS-26-5": []map[string]any{
		{"udid": testUDID, "name": name, "state": state, "lastUsedAt": used},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

var madeSim = ports.MadeDevice{Platform: ports.DevicePlatformIOS, ID: testUDID, Name: "iPhone 17 Pro (s)"}

func TestInspectRenamedIsNotOurs(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"xcrun simctl list devices -j": simList(t, "My phone", "Shutdown", "")}})
	if state, err := p.InspectMade(context.Background(), madeSim); err != nil || !state.Present || state.Ours {
		t.Fatalf("simulator: %+v, %v", state, err)
	}
	p = newMaker(t, avdTools(t))
	made, err := p.MakeDevice(context.Background(), pixelSpec, "s")
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(avdHome(), made.ID+".avd", "config.ini"), "avd.ini.displayname=My phone\n")
	if state, err := p.InspectMade(context.Background(), made); err != nil || !state.Present || state.Ours {
		t.Fatalf("emulator: %+v, %v", state, err)
	}
}

func TestInspectUnreadableNameIsError(t *testing.T) {
	p := newMaker(t, avdTools(t))
	made, err := p.MakeDevice(context.Background(), pixelSpec, "s")
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(avdHome(), made.ID+".avd", "config.ini")
	writeTestFile(t, config, "hw.keyboard=yes\n")
	if state, err := p.InspectMade(context.Background(), made); err == nil {
		t.Fatalf("an emulator without a name passed for one nobody renamed: %+v", state)
	}
	if err := os.Remove(config); err != nil {
		t.Fatal(err)
	}
	if err := p.DeleteMade(context.Background(), made); err == nil {
		t.Fatal("deleted an emulator whose settings cannot be read")
	}
}

// avdmanager follows ANDROID_USER_HOME, which the emulator ignores: a device
// made there would never start.
func TestAVDsGoWhereTheEmulatorLooks(t *testing.T) {
	box := &toolbox{answers: map[string]string{"env ANDROID_AVD_HOME=": "", "ps ": ""}}
	p := newMaker(t, box)
	home := os.Getenv("HOME")
	t.Setenv("USERPROFILE", home)
	t.Setenv("ANDROID_AVD_HOME", "")
	t.Setenv("ANDROID_PREFS_ROOT", "")
	t.Setenv("ANDROID_SDK_HOME", "")
	t.Setenv("ANDROID_USER_HOME", filepath.Join(home, "elsewhere"))
	want := filepath.Join(home, ".android", "avd")
	box.onRun = func(line string) {
		// avdmanager passes over a folder that is not there.
		if _, err := os.Stat(want); err == nil && strings.Contains(line, "avdmanager create avd") {
			writeTestFile(t, filepath.Join(want, "Pixel_9_s.avd", "config.ini"), "hw.ramSize=2G\n")
		}
	}
	made, err := p.MakeDevice(context.Background(), pixelSpec, "s")
	if err != nil {
		t.Fatalf("%v, ran %v", err, box.ran)
	}
	if err := p.DeleteMade(context.Background(), made); err != nil {
		t.Fatal(err)
	}
	if last := box.ran[len(box.ran)-1]; !strings.HasPrefix(last, "env ANDROID_AVD_HOME="+want+" ") || !strings.Contains(last, "delete avd") {
		t.Fatalf("ran %q", last)
	}
	t.Setenv("ANDROID_PREFS_ROOT", filepath.Join(home, "prefs"))
	if got := avdHome(); got != filepath.Join(home, "prefs", ".android", "avd") {
		t.Fatalf("avdHome() = %s", got)
	}
}

func TestInspectLastUsedIsTheLaterOfStartAndStop(t *testing.T) {
	p := newMaker(t, &toolbox{answers: map[string]string{"xcrun simctl list devices -j": simList(t, madeSim.Name, "Shutdown", "2026-12-19T12:49:35Z")}})
	plist := filepath.Join(p.DeviceStorageDir(ports.DevicePlatformIOS), testUDID, "device.plist")
	writeTestFile(t, plist, "")
	stopped := time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC)
	if err := os.Chtimes(plist, stopped, stopped); err != nil {
		t.Fatal(err)
	}
	if state, err := p.InspectMade(context.Background(), madeSim); err != nil || !state.Ours || !state.UsedAt.Equal(stopped) {
		t.Fatalf("state %+v, %v", state, err)
	}
}

func TestInspectListFailureIsError(t *testing.T) {
	list := "xcrun simctl list devices -j"
	p := newMaker(t, &toolbox{answers: map[string]string{list: ""}, fails: map[string]bool{list: true}})
	if _, err := p.InspectMade(context.Background(), madeSim); err == nil {
		t.Fatal("a failed list passed for an answer")
	}
	p = newMaker(t, &toolbox{answers: map[string]string{list: `{"devices":{}}`}})
	if state, err := p.InspectMade(context.Background(), madeSim); err != nil || state.Present {
		t.Fatalf("gone: %+v, %v", state, err)
	}
	if err := os.MkdirAll(filepath.Join(p.DeviceStorageDir(ports.DevicePlatformIOS), testUDID), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := p.InspectMade(context.Background(), madeSim); err == nil {
		t.Fatal("an unlisted simulator whose data is still there passed for gone")
	}
	p = newMaker(t, avdTools(t))
	made, err := p.MakeDevice(context.Background(), pixelSpec, "s")
	if err != nil {
		t.Fatal(err)
	}
	p.run = (&toolbox{}).run
	if _, err := p.InspectMade(context.Background(), made); err == nil {
		t.Fatal("an unread process table passed for an emulator that is off")
	}
}

func TestDeleteRefusesRunningOrForeign(t *testing.T) {
	for name, list := range map[string]string{
		"running": simList(t, madeSim.Name, "Booted", ""),
		"booting": simList(t, madeSim.Name, "Booting", ""),
		"renamed": simList(t, "Mine", "Shutdown", ""),
		"gone":    `{"devices":{}}`,
	} {
		box := &toolbox{answers: map[string]string{"xcrun simctl list devices -j": list, "xcrun simctl delete": ""}}
		if err := newMaker(t, box).DeleteMade(context.Background(), madeSim); err == nil {
			t.Errorf("%s: deleted", name)
		}
		if slices.ContainsFunc(box.ran, func(l string) bool { return strings.Contains(l, "delete") }) {
			t.Errorf("%s: ran %v", name, box.ran)
		}
	}
	box := &toolbox{answers: map[string]string{"xcrun simctl list devices -j": simList(t, madeSim.Name, "Shutdown", ""), "xcrun simctl delete": ""}}
	p := newMaker(t, box)
	logs := filepath.Join(os.Getenv("HOME"), "Library", "Logs", "CoreSimulator", testUDID)
	writeTestFile(t, filepath.Join(logs, "system.log"), "")
	if err := p.DeleteMade(context.Background(), madeSim); err != nil || !slices.Contains(box.ran, "xcrun simctl delete "+testUDID) {
		t.Fatalf("err %v, ran %v", err, box.ran)
	}
	if _, err := os.Stat(logs); runtime.GOOS == "darwin" && !os.IsNotExist(err) {
		t.Fatal("its logs were left behind")
	}
}

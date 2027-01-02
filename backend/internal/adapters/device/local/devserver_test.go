package local

import (
	"context"
	"encoding/base64"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var (
	devPhone    = ports.DeviceInfo{ID: testUDID, Name: "iPhone", Platform: ports.DevicePlatformIOS}
	devEmulator = ports.DeviceInfo{ID: "emulator-5554", Name: "Pixel_9", Platform: ports.DevicePlatformAndroid}
)

func writtenPrefs(t *testing.T, box *toolbox) string {
	t.Helper()
	for _, line := range box.ran {
		if m := regexp.MustCompile(`echo ([A-Za-z0-9+/=]+) \| base64 -d`).FindStringSubmatch(line); m != nil {
			raw, err := base64.StdEncoding.DecodeString(m[1])
			if err != nil {
				t.Fatal(err)
			}
			return string(raw)
		}
	}
	t.Fatalf("no settings written: %v", box.ran)
	return ""
}

func TestDevServerOnASimulator(t *testing.T) {
	const spawn = "xcrun simctl spawn " + testUDID + " "
	box := &toolbox{answers: map[string]string{
		"xcrun simctl get_app_container": "/x", "xcrun simctl terminate": "not running", spawn + "defaults": "", spawn + "launchctl list": "",
	}, fails: map[string]bool{"xcrun simctl terminate": true}}
	p := newMaker(t, box)
	if err := p.SetDevServer(context.Background(), devPhone, "com.example", 8090); err != nil {
		t.Fatal(err)
	}
	stop := "xcrun simctl terminate " + testUDID + " com.example"
	write := "xcrun simctl spawn " + testUDID + " defaults write com.example RCT_jsLocation localhost:8090"
	if s, w := slices.Index(box.ran, stop), slices.Index(box.ran, write); s < 0 || w < s {
		t.Fatalf("ran %v, want the app stopped, then the address written", box.ran)
	}

	box.answers[spawn+"launchctl list"] = "123\t0\tUIKitApplication:com.example[1a2b][rb-legacy]"
	box.ran = nil
	if err := p.SetDevServer(context.Background(), devPhone, "com.example", 8090); err == nil || slices.Contains(box.ran, write) {
		t.Fatalf("err = %v, ran %v, want no address written while the app runs", err, box.ran)
	}

	box.answers[spawn+"defaults"] = "Domain (com.example) not found.\nDefaults have not been changed."
	box.fails[spawn+"defaults"] = true
	if err := p.ClearDevServer(context.Background(), devPhone, "com.example", 8090); err != nil {
		t.Fatalf("clearing an address that is gone failed: %v", err)
	}
	box.answers[spawn+"defaults"] = "Invalid device state"
	if err := p.ClearDevServer(context.Background(), devPhone, "com.example", 8090); err == nil {
		t.Fatal("a failed clear passed as done")
	}
}

func TestDevServerOnAndroid(t *testing.T) {
	const adb = "adb -s emulator-5554 "
	prefs := "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name=\"debug_http_host\">localhost:8081</string>\n    <boolean name=\"hot\" value=\"true\" />\n</map>\n"
	newBox := func(prefs string) *toolbox {
		return &toolbox{answers: map[string]string{
			adb + "shell am force-stop com.example": "", adb + "reverse": "", adb + "shell run-as com.example id": "uid=1",
			adb + "shell run-as com.example cat": prefs, adb + "shell run-as com.example sh": "",
		}, fails: map[string]bool{}}
	}
	for name, before := range map[string]string{"set before": prefs, "other settings only": strings.Replace(prefs, "    <string name=\"debug_http_host\">localhost:8081</string>\n", "", 1), "no settings": "", "empty": "<map />"} {
		t.Run(name, func(t *testing.T) {
			box := newBox(before)
			if err := newMaker(t, box).SetDevServer(context.Background(), devEmulator, "com.example", 8090); err != nil {
				t.Fatal(err)
			}
			after := writtenPrefs(t, box)
			if strings.Count(after, "debug_http_host") != 1 || !strings.Contains(after, `<string name="debug_http_host">localhost:8090</string>`) || !strings.HasSuffix(strings.TrimSpace(after), "</map>") {
				t.Fatalf("settings = %s", after)
			}
			if strings.Contains(before, "hot") != strings.Contains(after, `<boolean name="hot" value="true" />`) {
				t.Fatalf("other settings changed: %s", after)
			}
			if !slices.Contains(box.ran, adb+"reverse tcp:8090 tcp:8090") {
				t.Fatalf("port not forwarded: %v", box.ran)
			}
		})
	}
	t.Run("cleared", func(t *testing.T) {
		box := newBox(prefs)
		if err := newMaker(t, box).ClearDevServer(context.Background(), devEmulator, "com.example", 8081); err != nil {
			t.Fatal(err)
		}
		if after := writtenPrefs(t, box); strings.Contains(after, "debug_http_host") || !strings.Contains(after, `name="hot"`) {
			t.Fatalf("settings = %s", after)
		}
		if !slices.Contains(box.ran, adb+"reverse --remove tcp:8081") {
			t.Fatalf("forwarding left on: %v", box.ran)
		}
	})
	t.Run("forwarding", func(t *testing.T) {
		for listed, gone := range map[string]bool{"": true, "host-19 tcp:18081 tcp:18081\n": true, "host-19 tcp:8081 tcp:8081\n": false} {
			box := newBox(prefs)
			delete(box.answers, adb+"reverse")
			box.answers[adb+"reverse --remove"], box.answers[adb+"reverse --list"] = "error", listed
			box.fails[adb+"reverse --remove"] = true
			err := newMaker(t, box).ClearDevServer(context.Background(), devEmulator, "com.example", 8081)
			if (err == nil) != gone {
				t.Fatalf("still forwarded %q: err = %v", listed, err)
			}
			if strings.Contains(writtenPrefs(t, box), "debug_http_host") {
				t.Fatal("the app's address was left set")
			}
		}
	})
	t.Run("not a debug build", func(t *testing.T) {
		box := newBox(prefs)
		box.answers[adb+"shell run-as com.example id"] = "run-as: package not debuggable: com.example"
		box.fails[adb+"shell run-as com.example id"] = true
		p := newMaker(t, box)
		if err := p.SetDevServer(context.Background(), devEmulator, "com.example", 8090); err == nil || !strings.Contains(err.Error(), "debug build") {
			t.Fatalf("err = %v, want it to ask for a debug build", err)
		}
		if err := p.ClearDevServer(context.Background(), devEmulator, "com.example", 8090); err != nil {
			t.Fatalf("clearing an app without an address failed: %v", err)
		}
	})
	t.Run("a name that is not a package", func(t *testing.T) {
		box := newBox(prefs)
		if err := newMaker(t, box).SetDevServer(context.Background(), devEmulator, "com.example;reboot", 8090); err == nil || len(box.ran) != 0 {
			t.Fatalf("err = %v, ran %v", err, box.ran)
		}
	})
}

func TestABIs(t *testing.T) {
	box := &toolbox{answers: map[string]string{"adb -s emulator-5554 shell getprop ro.product.cpu.abilist": "arm64-v8a,armeabi-v7a\n"}}
	if abis, err := newMaker(t, box).ABIs(context.Background(), devEmulator); err != nil || !slices.Equal(abis, []string{"arm64-v8a", "armeabi-v7a"}) {
		t.Fatalf("abis = %v, %v", abis, err)
	}
}

package local

import (
	"context"
	"encoding/base64"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var (
	_ ports.DeviceDevServer = (*Provider)(nil)
	_ ports.DeviceABILister = (*Provider)(nil)
)

// ABIs lists the processors an Android device runs native code for.
func (p *Provider) ABIs(ctx context.Context, device ports.DeviceInfo) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	out, err := p.run(ctx, adbPath(), "-s", device.ID, "shell", "getprop", "ro.product.cpu.abilist")
	if err != nil {
		return nil, errors.Errorf("read %s's processor: %w: %s", device.Name, err, lastLines(string(out), 2))
	}
	return strings.FieldsFunc(strings.TrimSpace(string(out)), func(r rune) bool { return r == ',' }), nil
}

// SetDevServer points an installed debug app at the dev server on port of
// this machine. React Native reads the address from the app's own settings.
func (p *Provider) SetDevServer(ctx context.Context, device ports.DeviceInfo, appID string, port int) error {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	address := fmt.Sprintf("localhost:%d", port)
	if device.Platform == ports.DevicePlatformIOS {
		if _, err := p.run(ctx, "xcrun", "simctl", "get_app_container", device.ID, appID); err != nil {
			return errors.Errorf("%s is not installed on %s", appID, device.Name)
		}
		// Also fails when the app is not running, which is as good.
		if out, err := p.run(ctx, "xcrun", "simctl", "terminate", device.ID, appID); err != nil {
			if running, listErr := p.run(ctx, "xcrun", "simctl", "spawn", device.ID, "launchctl", "list"); listErr == nil && strings.Contains(string(running), "UIKitApplication:"+appID+"[") {
				return errors.Errorf("stop %s on %s: %w: %s", appID, device.Name, err, lastLines(string(out), 2))
			}
		}
		return p.runTool(ctx, "xcrun", "simctl", "spawn", device.ID, "defaults", "write", appID, "RCT_jsLocation", address)
	}
	if !androidPackagePattern.MatchString(appID) {
		return errors.Errorf("%q is not an Android package name", appID)
	}
	if out, err := p.run(ctx, adbPath(), "-s", device.ID, "shell", "run-as", appID, "id"); err != nil {
		if notDebugApp(out) {
			return errors.Errorf("%s has no debug build installed on %s, and only a debug build loads from a dev server", appID, device.Name)
		}
		return errors.Errorf("reach %s on %s: %w: %s", appID, device.Name, err, lastLines(string(out), 2))
	}
	// Forwarded rather than reached at 10.0.2.2, the emulator's name for this
	// machine: Expo's server refuses that one when it listens on localhost only.
	forward := fmt.Sprintf("tcp:%d", port)
	if err := p.runTool(ctx, adbPath(), "-s", device.ID, "reverse", forward, forward); err != nil {
		return err
	}
	return p.writeDevServerHost(ctx, device, appID, address)
}

// ClearDevServer undoes SetDevServer.
func (p *Provider) ClearDevServer(ctx context.Context, device ports.DeviceInfo, appID string, port int) error {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	if device.Platform == ports.DevicePlatformIOS {
		out, err := p.run(ctx, "xcrun", "simctl", "spawn", device.ID, "defaults", "delete", appID, "RCT_jsLocation")
		if err != nil && !strings.Contains(string(out), "not found") && !strings.Contains(string(out), "does not exist") {
			return errors.Errorf("clear %s's dev server: %w: %s", appID, err, lastLines(string(out), 2))
		}
		return nil
	}
	if !androidPackagePattern.MatchString(appID) {
		return errors.Errorf("%q is not an Android package name", appID)
	}
	forward := fmt.Sprintf("tcp:%d", port)
	removeErr := p.runTool(ctx, adbPath(), "-s", device.ID, "reverse", "--remove", forward)
	if removeErr != nil {
		// Also fails when a restart dropped the forwarding already.
		if listed, err := p.run(ctx, adbPath(), "-s", device.ID, "reverse", "--list"); err == nil && !slices.Contains(strings.Fields(string(listed)), forward) {
			removeErr = nil
		}
	}
	if out, err := p.run(ctx, adbPath(), "-s", device.ID, "shell", "run-as", appID, "id"); err != nil {
		if notDebugApp(out) {
			return removeErr
		}
		return errors.Errorf("reach %s on %s: %w: %s", appID, device.Name, err, lastLines(string(out), 2))
	}
	return errors.Join(removeErr, p.writeDevServerHost(ctx, device, appID, ""))
}

// notDebugApp reads run-as's refusal: the app is gone, or a release build.
func notDebugApp(out []byte) bool {
	return slices.ContainsFunc([]string{"unknown package", "is unknown", "not debuggable", "not an application"}, func(refusal string) bool {
		return strings.Contains(string(out), refusal)
	})
}

var devServerHostPattern = regexp.MustCompile(`[ \t]*<string name="debug_http_host">[^<]*</string>\r?\n?`)

// writeDevServerHost sets (or, empty, removes) the address in the app's
// settings file. The app is stopped first: a running one keeps its settings in
// memory and writes them back.
func (p *Provider) writeDevServerHost(ctx context.Context, device ports.DeviceInfo, pkg, address string) error {
	if err := p.runTool(ctx, adbPath(), "-s", device.ID, "shell", "am", "force-stop", pkg); err != nil {
		return err
	}
	file := "shared_prefs/" + pkg + "_preferences.xml"
	// The file is missing until the app first saves a setting.
	out, err := p.run(ctx, adbPath(), "-s", device.ID, "shell", "run-as", pkg, "cat", file)
	before := string(out)
	if err != nil {
		if !strings.Contains(before, "No such file") {
			return errors.Errorf("read %s's settings: %w: %s", pkg, err, lastLines(before, 2))
		}
		before = ""
	}
	after := devServerSettings(before, address)
	if after == before {
		return nil
	}
	script := fmt.Sprintf("'mkdir -p shared_prefs && echo %s | base64 -d > %s.ao && mv %s.ao %s'", base64.StdEncoding.EncodeToString([]byte(after)), file, file, file)
	return p.runTool(ctx, adbPath(), "-s", device.ID, "shell", "run-as", pkg, "sh", "-c", script)
}

func devServerSettings(settings, address string) string {
	settings = devServerHostPattern.ReplaceAllString(settings, "")
	if address == "" {
		return settings
	}
	entry := "<map>\n    <string name=\"debug_http_host\">" + address + "</string>"
	if strings.Contains(settings, "<map>") {
		return strings.Replace(settings, "<map>", entry, 1)
	}
	return "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n" + entry + "\n</map>\n"
}

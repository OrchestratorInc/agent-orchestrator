package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

const fingerprintTimeout = time.Minute

var errNoExpoApp = errors.New("there is no Expo app here. Run this in the app's folder, or name the build: ao device install <path>")

var errNoFingerprintTool = errors.New("the project's @expo/fingerprint is missing. Install the project's dependencies, then run this again")

type deviceBuildDTO struct {
	Reused    bool       `json:"reused"`
	SavedAt   *time.Time `json:"savedAt,omitempty"`
	Shared    bool       `json:"shared"`
	NotShared string     `json:"notShared,omitempty"`
}

type deviceDevServerDTO struct {
	Port      int  `json:"port"`
	Answering bool `json:"answering"`
}

// nativeCode names the native code of the Expo app at or above one of dirs:
// its fingerprint, and the Xcode that builds it. It runs the project's own
// tool, which reads the app's config, so it is the session's to run and not
// the daemon's.
func (c *commandContext) nativeCode(ctx context.Context, platform string, dirs ...string) (fingerprint, toolchain string, err error) {
	app, tool := "", ""
	for _, dir := range dirs {
		if app, tool = findExpoApp(dir); app != "" {
			break
		}
	}
	if app == "" {
		return "", "", errNoExpoApp
	}
	if tool == "" {
		return "", "", errNoFingerprintTool
	}
	ctx, cancel := context.WithTimeout(ctx, fingerprintTimeout)
	defer cancel()
	out, err := c.deps.CommandOutputInDir(ctx, app, "node", tool, "fingerprint:generate", "--platform", platform)
	if err != nil {
		return "", "", errors.Errorf("the fingerprint of the app's native code could not be worked out: %w: %s", err, lastLine(string(out)))
	}
	if fingerprint = readFingerprint(string(out)); fingerprint == "" {
		return "", "", errors.New("the project's @expo/fingerprint gave no fingerprint of the app's native code")
	}
	if platform != "ios" {
		return fingerprint, "", nil
	}
	version, err := c.deps.CommandOutputInDir(ctx, app, "xcodebuild", "-version")
	if err != nil {
		return "", "", errors.Errorf("the Xcode version could not be read: %w", err)
	}
	build := xcodeBuildPattern.FindSubmatch(version)
	if build == nil {
		return "", "", errors.New("the Xcode version could not be read")
	}
	return fingerprint, string(build[1]), nil
}

// readFingerprint finds the tool's JSON among whatever the app's config and
// Node print around it.
func readFingerprint(out string) string {
	at := 0
	for line := range strings.Lines(out) {
		if strings.HasPrefix(line, "{") {
			var result struct {
				Hash string `json:"hash"`
			}
			if json.NewDecoder(strings.NewReader(out[at:])).Decode(&result) == nil && result.Hash != "" {
				return result.Hash
			}
		}
		at += len(line)
	}
	return ""
}

var xcodeBuildPattern = regexp.MustCompile(`Build version ([0-9A-Za-z.]+)`)

// findExpoApp returns the nearest folder at or above dir that is an Expo app,
// and its fingerprint tool, which a monorepo keeps further up. The tool is
// empty until the project's dependencies are installed.
func findExpoApp(dir string) (app, tool string) {
	for ; ; dir = filepath.Dir(dir) {
		var pkg struct {
			Dependencies map[string]string `json:"dependencies"`
		}
		raw, err := os.ReadFile(filepath.Join(dir, "package.json")) //nolint:gosec // the session's own project
		if err == nil && json.Unmarshal(raw, &pkg) == nil && pkg.Dependencies["expo"] != "" {
			break
		}
		if filepath.Dir(dir) == dir {
			return "", ""
		}
	}
	for at := dir; ; at = filepath.Dir(at) {
		modules := filepath.Join(at, "node_modules")
		places := []string{modules, filepath.Join(modules, "expo", "node_modules")}
		// pnpm keeps Expo's own dependencies beside the folder it links to.
		if expo, err := filepath.EvalSymlinks(filepath.Join(modules, "expo")); err == nil {
			places = append(places, filepath.Dir(expo))
		}
		for _, under := range places {
			tool := filepath.Join(under, "@expo", "fingerprint", "bin", "cli.js")
			if _, err := os.Stat(tool); err == nil {
				return dir, tool
			}
		}
		if filepath.Dir(at) == at {
			return dir, ""
		}
	}
}

// installBody is the request for an install: with a path that build, and with
// none the saved one. unsaved is why a build could not even be offered to
// other sessions.
func (c *commandContext) installBody(ctx context.Context, platform, path string, private bool) (body map[string]any, unsaved string, err error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, "", err
	}
	if path == "" {
		var held sessionDeviceDTO
		if platform == "" {
			if err := c.sessionDeviceGet(ctx, "", &held); err != nil {
				return nil, "", err
			}
			if len(held.Leases) > 1 {
				return nil, "", usageError{errors.New("this session has two devices. Name one with --platform ios or --platform android")}
			}
			if held.Lease == nil {
				return nil, "", errors.New("this session has no device. Run `ao device open` first")
			}
			platform = held.Lease.Device.Platform
		}
		fingerprint, toolchain, err := c.nativeCode(ctx, platform, cwd)
		if err != nil {
			return nil, "", err
		}
		return nativeCodeBody(fingerprint, toolchain), "", nil
	}
	body = map[string]any{"path": path}
	if private {
		body["private"] = true
		return body, "", nil
	}
	built := map[string]string{".app": "ios", ".apk": "android"}[strings.ToLower(filepath.Ext(path))]
	if built == "" {
		return body, "", nil
	}
	fingerprint, toolchain, err := c.nativeCode(ctx, built, filepath.Dir(path), cwd)
	if err == nil {
		maps.Copy(body, nativeCodeBody(fingerprint, toolchain))
	} else if !errors.Is(err, errNoExpoApp) {
		unsaved = err.Error()
	}
	return body, unsaved, nil
}

func nativeCodeBody(fingerprint, toolchain string) map[string]any {
	body := map[string]any{"fingerprint": fingerprint}
	if toolchain != "" {
		body["toolchain"] = toolchain
	}
	return body
}

func installedMessage(out sessionDeviceDTO, path, unsaved string, now time.Time) string {
	if path == "" {
		age := ""
		if out.Build != nil && out.Build.SavedAt != nil {
			age = " from " + buildAge(now.Sub(*out.Build.SavedAt))
		}
		return "Installed the saved build" + age + " on " + deviceName(out) + ". Start the dev server to load your code.\n"
	}
	message := fmt.Sprintf("Installed %s on %s\n", path, deviceName(out))
	if out.Build != nil && out.Build.Shared {
		return message + "Saved it for this project's other sessions.\n"
	}
	if out.Build != nil && out.Build.NotShared != "" {
		unsaved = out.Build.NotShared
	}
	if unsaved != "" {
		message += "Not saved for other sessions: " + unsaved + ".\n"
	}
	return message
}

func buildAge(age time.Duration) string {
	count, unit := int(age.Hours()/24), "day"
	switch {
	case age < time.Minute:
		return "less than a minute ago"
	case age < time.Hour:
		count, unit = int(age.Minutes()), "minute"
	case age < 24*time.Hour:
		count, unit = int(age.Hours()), "hour"
	}
	if count == 1 {
		return "1 " + unit + " ago"
	}
	return fmt.Sprintf("%d %ss ago", count, unit)
}

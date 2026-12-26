package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/daemonmeta"
)

// writeMarker writes a ~/.ao/app-state.json marker pointing at appPath into the
// configured state dir (AO_RUN_FILE's directory).
func writeMarker(t *testing.T, cfg testConfig, appPath string) {
	t.Helper()
	st := appState{SchemaVersion: 1, AppPath: appPath, InstallSource: "npm-bootstrap"}
	data, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(cfg.runFile)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, appStateFileName), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// makeBundle creates a path that stats as a usable bundle on the host OS:
// a directory on macOS (.app), a regular file on Windows/Linux (exe/AppImage),
// matching isUsableBundle's per-OS rule.
func makeBundle(t *testing.T, name string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if runtime.GOOS == "darwin" {
		if err := os.MkdirAll(p, 0o750); err != nil {
			t.Fatal(err)
		}
		return p
	}
	if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestResolveApp_MarkerHit(t *testing.T) {
	cfg := setConfigEnv(t)
	bundle := makeBundle(t, appBundleName)
	writeMarker(t, cfg, bundle)
	// No scan locations: a hit must come from the marker.
	t.Cleanup(swapScanLocations(func() []string { return nil }))
	// Point the preferred location at nothing so this exercises the marker,
	// not the real /Applications on a macOS dev box.
	t.Cleanup(swapPreferredAppPath(func() string { return "" }))

	c := &commandContext{deps: Deps{}.withDefaults()}
	got := c.resolveApp()
	if got != bundle {
		t.Fatalf("resolveApp = %q, want marker path %q", got, bundle)
	}
}

// The downgrade the marker used to re-propagate: a stale copy that got
// launched leaves the marker pointing at itself, and `ao start` would reopen
// that copy forever instead of the install the updater maintains.
func TestResolveApp_PreferredOutranksMarker(t *testing.T) {
	cfg := setConfigEnv(t)
	stale := makeBundle(t, appBundleName)
	writeMarker(t, cfg, stale)
	installed := makeBundle(t, appBundleName)
	t.Cleanup(swapPreferredAppPath(func() string { return installed }))
	t.Cleanup(swapScanLocations(func() []string { return nil }))

	c := &commandContext{deps: Deps{}.withDefaults()}
	got := c.resolveApp()
	if got != installed {
		t.Fatalf("resolveApp = %q, want installed path %q", got, installed)
	}
}

// An absent preferred location must not shadow a good marker.
func TestResolveApp_PreferredMissingFallsBackToMarker(t *testing.T) {
	cfg := setConfigEnv(t)
	bundle := makeBundle(t, appBundleName)
	writeMarker(t, cfg, bundle)
	t.Cleanup(swapPreferredAppPath(func() string {
		return filepath.Join(t.TempDir(), "gone", appBundleName)
	}))
	t.Cleanup(swapScanLocations(func() []string { return nil }))

	c := &commandContext{deps: Deps{}.withDefaults()}
	got := c.resolveApp()
	if got != bundle {
		t.Fatalf("resolveApp = %q, want marker path %q", got, bundle)
	}
}

func TestResolveApp_MarkerMissThenScanHit(t *testing.T) {
	cfg := setConfigEnv(t)
	// Marker points at a path that does not exist -> must fall through to scan.
	writeMarker(t, cfg, filepath.Join(t.TempDir(), "gone", appBundleName))
	scanBundle := makeBundle(t, appBundleName)
	t.Cleanup(swapScanLocations(func() []string { return []string{scanBundle} }))
	t.Cleanup(swapPreferredAppPath(func() string { return "" }))

	c := &commandContext{deps: Deps{}.withDefaults()}
	got := c.resolveApp()
	if got != scanBundle {
		t.Fatalf("resolveApp = %q, want scan path %q", got, scanBundle)
	}
}

func TestResolveApp_ScanMissReturnsEmpty(t *testing.T) {
	setConfigEnv(t) // no marker written
	t.Cleanup(swapScanLocations(func() []string {
		return []string{filepath.Join(t.TempDir(), "nope", appBundleName)}
	}))
	t.Cleanup(swapPreferredAppPath(func() string { return "" }))

	c := &commandContext{deps: Deps{}.withDefaults()}
	got := c.resolveApp()
	if got != "" {
		t.Fatalf("resolveApp = %q, want empty", got)
	}
}

func TestAssetArchMapping(t *testing.T) {
	cases := map[string]struct {
		want    string
		wantErr bool
	}{
		"arm64": {want: "arm64"},
		"amd64": {want: "x64"},
		"386":   {wantErr: true},
	}
	for goarch, tc := range cases {
		got, err := assetArch(goarch)
		if tc.wantErr {
			if err == nil {
				t.Errorf("assetArch(%q) = %q, want error", goarch, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("assetArch(%q): unexpected error %v", goarch, err)
		}
		if got != tc.want {
			t.Errorf("assetArch(%q) = %q, want %q", goarch, got, tc.want)
		}
	}
}

func TestAssetName_PerOS(t *testing.T) {
	got, err := assetName()
	if err != nil {
		// Linux publishes only an amd64 desktop app; other arches must error.
		if runtime.GOOS == "linux" && runtime.GOARCH != "amd64" {
			return
		}
		t.Fatalf("assetName() unexpected error: %v", err)
	}
	switch runtime.GOOS {
	case "darwin":
		if got != "agent-orchestrator-darwin-arm64.zip" && got != "agent-orchestrator-darwin-x64.zip" {
			t.Fatalf("darwin assetName = %q", got)
		}
	case "windows":
		want := "agent-orchestrator-win32-x64.exe"
		if runtime.GOARCH == "arm64" {
			want = "agent-orchestrator-win32-arm64.exe"
		}
		if got != want {
			t.Fatalf("windows assetName = %q, want %q", got, want)
		}
	case "linux":
		if got != "agent-orchestrator-linux-x64.AppImage" {
			t.Fatalf("linux assetName = %q, want agent-orchestrator-linux-x64.AppImage", got)
		}
	}
}

func TestRequireAMD64(t *testing.T) {
	// Host-independent: requireAMD64 keys off runtime.GOARCH, which is amd64 or
	// arm64 on every CI/dev host. Either branch is a valid assertion.
	got, err := requireAMD64()
	if runtime.GOARCH == "amd64" {
		if err != nil || got != "x64" {
			t.Fatalf("requireAMD64() on amd64 = (%q, %v), want (x64, nil)", got, err)
		}
	} else if err == nil {
		t.Fatalf("requireAMD64() on %s = nil error, want unsupported-arch error", runtime.GOARCH)
	}
}

func TestWindowsInstalledExe(t *testing.T) {
	got := windowsInstalledExe("C:\\Users\\me\\AppData\\Local")
	want := filepath.Join("C:\\Users\\me\\AppData\\Local", "Programs", "Agent Orchestrator", "agent-orchestrator.exe")
	if got != want {
		t.Fatalf("windowsInstalledExe = %q, want %q", got, want)
	}
}

func TestKnownAppLocations_HostOS(t *testing.T) {
	// knownAppLocations must return at least one candidate on every supported OS
	// (given the relevant env). Windows needs LOCALAPPDATA; set it so the test is
	// deterministic regardless of host.
	if runtime.GOOS == "windows" {
		t.Setenv("LOCALAPPDATA", "C:\\Users\\me\\AppData\\Local")
	}
	switch runtime.GOOS {
	case "darwin", "windows", "linux":
		if len(knownAppLocations()) == 0 {
			t.Fatalf("knownAppLocations() empty on %s", runtime.GOOS)
		}
	}
}

func TestIsUsableBundle_RegularFileVsDir(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "agent-orchestrator.AppImage")
	if err := os.WriteFile(file, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	subdir := filepath.Join(dir, "Agent Orchestrator.app")
	if err := os.MkdirAll(subdir, 0o750); err != nil {
		t.Fatal(err)
	}
	switch runtime.GOOS {
	case "darwin":
		if !isUsableBundle(subdir) {
			t.Fatal("darwin: dir bundle should be usable")
		}
		if isUsableBundle(file) {
			t.Fatal("darwin: regular file should not be a usable bundle")
		}
	case "windows", "linux":
		if !isUsableBundle(file) {
			t.Fatal("win/linux: regular file should be usable")
		}
		if isUsableBundle(subdir) {
			t.Fatal("win/linux: directory should not be a usable bundle")
		}
	}
	if isUsableBundle(filepath.Join(dir, "missing")) {
		t.Fatal("missing path should not be usable")
	}
}

func TestDownloadURLUsesReleaseRepo(t *testing.T) {
	orig := releaseRepo
	releaseRepo = "owner/repo"
	t.Cleanup(func() { releaseRepo = orig })

	got := downloadURL("agent-orchestrator-darwin-arm64.zip")
	want := "https://github.com/owner/repo/releases/latest/download/agent-orchestrator-darwin-arm64.zip"
	if got != want {
		t.Fatalf("downloadURL = %q, want %q", got, want)
	}
}

func TestRegisterLinuxProtocolHandler(t *testing.T) {
	dataHome := t.TempDir()
	t.Setenv("XDG_DATA_HOME", dataHome)
	var commands [][]string
	c := &commandContext{deps: Deps{
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			commands = append(commands, append([]string{name}, args...))
			if len(args) > 0 && args[0] == "query" {
				return []byte(linuxDesktopEntryName + "\n"), nil
			}
			return nil, nil
		},
	}.withDefaults()}

	appPath := "/tmp/Agent Orchestrator 100%.AppImage"
	if err := c.registerLinuxProtocolHandler(context.Background(), appPath); err != nil {
		t.Fatal(err)
	}
	entryPath := filepath.Join(dataHome, "applications", linuxDesktopEntryName)
	entry, err := os.ReadFile(entryPath)
	if err != nil {
		t.Fatal(err)
	}
	content := string(entry)
	if !strings.Contains(content, "\nName=Orchestrator\n") {
		t.Fatalf("desktop entry does not use the visible app name:\n%s", content)
	}
	if !strings.Contains(content, "\nNoDisplay=true\n") {
		t.Fatalf("protocol handler must stay hidden from app menus:\n%s", content)
	}
	if !strings.Contains(content, `Exec="/tmp/Agent Orchestrator 100%%.AppImage" %u`) {
		t.Fatalf("desktop entry does not safely target AppImage:\n%s", content)
	}
	if !strings.Contains(content, "\nMimeType=x-scheme-handler/ao-app;x-scheme-handler/ao;\n") {
		t.Fatalf("desktop entry does not register ao-app and ao:\n%s", content)
	}
	wantCommands := [][]string{
		{"xdg-mime", "default", linuxDesktopEntryName, "x-scheme-handler/ao-app"},
		{"xdg-mime", "default", linuxDesktopEntryName, "x-scheme-handler/ao"},
		{"xdg-mime", "query", "default", "x-scheme-handler/ao-app"},
		{"xdg-mime", "query", "default", "x-scheme-handler/ao"},
	}
	if !reflect.DeepEqual(commands, wantCommands) {
		t.Fatalf("commands = %#v, want %#v", commands, wantCommands)
	}
}

func TestFetchAppDarwin_KeepsOnlyABuildSignedByTheReleaseTeam(t *testing.T) {
	if _, err := assetName(); err != nil {
		t.Skip(err)
	}
	for _, tc := range []struct {
		name        string
		codesignErr error
	}{
		{name: "signed by the release team"},
		{name: "fails the signature check", codesignErr: errors.New("exit status 3")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setConfigEnv(t)
			stateDir, err := aoStateDir()
			if err != nil {
				t.Fatal(err)
			}
			staging := filepath.Join(stateDir, "staging")
			appPath := filepath.Join(staging, appBundleName)
			unverified := filepath.Join(stateDir, "staging-unverified")
			unverifiedApp := filepath.Join(unverified, appBundleName)
			earlier := filepath.Join(staging, "earlier-download")
			if err := os.MkdirAll(earlier, 0o750); err != nil {
				t.Fatal(err)
			}
			var codesign []string
			var c *commandContext
			c = &commandContext{deps: Deps{
				HTTPClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("zip"))}, nil
				})},
				CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
					switch name {
					case "ditto":
						if runtime.GOOS == "darwin" {
							return nil, os.MkdirAll(unverifiedApp, 0o750)
						}
						return nil, os.WriteFile(unverifiedApp, nil, 0o600)
					case "/usr/bin/codesign":
						if codesign != nil {
							return nil, nil
						}
						codesign = args
						if _, err := os.Stat(appPath); !os.IsNotExist(err) {
							t.Errorf("the app is in place before it is checked: %v", err)
						}
						if _, err := c.fetchAppDarwin(context.Background(), io.Discard); err == nil || !strings.Contains(err.Error(), "already downloading") {
							t.Errorf("a second download during the check = %v, want it refused", err)
						}
						if !isUsableBundle(unverifiedApp) {
							t.Error("a second download removed the app being checked")
						}
						return []byte("code failed to satisfy specified code requirement(s)"), tc.codesignErr
					}
					return nil, errors.New("unexpected command " + name)
				},
			}.withDefaults()}

			got, err := c.fetchAppDarwin(context.Background(), io.Discard)

			wantCodesign := []string{
				"--verify", "--deep", "--strict",
				`-R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "X9LNSP8MC2"`,
				unverifiedApp,
			}
			if !reflect.DeepEqual(codesign, wantCodesign) {
				t.Fatalf("codesign args = %q, want %q", codesign, wantCodesign)
			}
			if tc.codesignErr == nil {
				if err != nil || got != appPath || !isUsableBundle(appPath) {
					t.Fatalf("fetchAppDarwin = %q, %v; want the staged app", got, err)
				}
				if _, statErr := os.Stat(earlier); !os.IsNotExist(statErr) {
					t.Fatalf("the earlier download is still in %s: %v", staging, statErr)
				}
				return
			}
			if err == nil || got != "" || !strings.Contains(err.Error(), "failed to satisfy") {
				t.Fatalf("fetchAppDarwin = %q, %v; want the signature failure", got, err)
			}
			for _, path := range []string{appPath, unverified} {
				if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
					t.Fatalf("the refused download is still at %s: %v", path, statErr)
				}
			}
			if _, statErr := os.Stat(earlier); statErr != nil {
				t.Fatalf("a refused download removed the earlier one: %v", statErr)
			}
		})
	}
}

func TestVerifyDarwinApp_WithTheRealCodesign(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("needs the macOS codesign tool")
	}
	const unmet = "failed to satisfy specified code requirement"
	c := &commandContext{deps: Deps{}.withDefaults()}
	ctx := context.Background()

	err := c.verifyDarwinApp(ctx, "/System/Applications/Calculator.app", releaseTeamID)
	if err == nil || !strings.Contains(err.Error(), unmet) {
		t.Fatalf("an app signed by Apple must fail the release team requirement, got %v", err)
	}

	if os.Getenv("CI") == "" {
		t.Skip("copying and checking Chrome takes 30 seconds; CI does it")
	}
	const installedChrome, chromeTeam = "/Applications/Google Chrome.app", "EQHXZ8M8AV"
	if _, statErr := os.Stat(installedChrome); statErr != nil {
		t.Skip("no Developer ID app on this machine to accept")
	}
	chrome := filepath.Join(t.TempDir(), "Google Chrome.app")
	if out, err := c.deps.CommandOutput(ctx, "ditto", "--norsrc", "--noextattr", installedChrome, chrome); err != nil {
		t.Fatalf("copy Chrome without the attributes --strict refuses: %v: %s", err, out)
	}
	if err := c.verifyDarwinApp(ctx, chrome, chromeTeam); err != nil {
		t.Fatalf("an app signed with its team's Developer ID must pass: %v", err)
	}
	err = c.verifyDarwinApp(ctx, chrome, releaseTeamID)
	if err == nil || !strings.Contains(err.Error(), unmet) {
		t.Fatalf("another team's Developer ID app must fail the release team requirement, got %v", err)
	}
}

func TestOpenApp_ArgConstruction(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("openApp launches via `open` only on darwin")
	}
	var gotName string
	var gotArgs []string
	c := &commandContext{deps: Deps{
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			gotName = name
			gotArgs = args
			return nil, nil
		},
	}.withDefaults()}

	opened, err := c.openApp(context.Background(), "/Applications/Agent Orchestrator.app", "npm-bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	if !opened {
		t.Fatal("openApp reported not opened")
	}
	if gotName != "open" {
		t.Fatalf("command = %q, want open", gotName)
	}
	wantArgs := []string{"/Applications/Agent Orchestrator.app", "--args", "--installed-via=npm-bootstrap"}
	if !reflect.DeepEqual(gotArgs, wantArgs) {
		t.Fatalf("args = %v, want %v", gotArgs, wantArgs)
	}

	// An app that was already installed is opened without an install source,
	// so it records the one it detects (brew-cask, dmg) instead of npm.
	if _, err := c.openApp(context.Background(), "/Applications/Agent Orchestrator.app", ""); err != nil {
		t.Fatal(err)
	}
	if want := []string{"/Applications/Agent Orchestrator.app"}; !reflect.DeepEqual(gotArgs, want) {
		t.Fatalf("args without install source = %v, want %v", gotArgs, want)
	}
}

func TestOpenApp_DetachedSpawnOnWinLinux(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		t.Skip("openApp spawns detached only on windows/linux")
	}
	var gotCfg processStartConfig
	c := &commandContext{deps: Deps{
		StartProcess: func(cfg processStartConfig) error {
			gotCfg = cfg
			return nil
		},
	}.withDefaults()}

	appPath := "/some/agent-orchestrator.AppImage"
	opened, err := c.openApp(context.Background(), appPath, "npm-bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	if !opened {
		t.Fatal("openApp reported not opened")
	}
	if gotCfg.Path != appPath {
		t.Fatalf("spawn path = %q, want %q", gotCfg.Path, appPath)
	}
	wantArgs := []string{"--installed-via=npm-bootstrap"}
	if !reflect.DeepEqual(gotCfg.Args, wantArgs) {
		t.Fatalf("spawn args = %v, want %v", gotCfg.Args, wantArgs)
	}
}

func TestOpenApp_SpawnFailureFallsBackToManual(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		t.Skip("detached-spawn fallback only on windows/linux")
	}
	c := &commandContext{deps: Deps{
		StartProcess: func(processStartConfig) error { return os.ErrNotExist },
	}.withDefaults()}

	opened, err := c.openApp(context.Background(), "/some/app", "")
	if err != nil {
		t.Fatalf("openApp should swallow spawn errors, got %v", err)
	}
	if opened {
		t.Fatal("openApp should report not-opened on spawn failure")
	}
}

// TestDownload_IgnoresShortClientTimeout proves download() does not inherit the
// 2s deps.HTTPClient timeout (sized for loopback probes), which would otherwise
// fail every real release download. The server responds after a delay that
// exceeds the injected client's tiny timeout; download must still succeed.
func TestDownload_IgnoresShortClientTimeout(t *testing.T) {
	const body = "release-zip-bytes"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(150 * time.Millisecond)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)

	c := &commandContext{deps: Deps{
		// 50ms timeout: if download honored this, the 150ms server would fail it.
		HTTPClient: &http.Client{Timeout: 50 * time.Millisecond},
	}.withDefaults()}

	dst := filepath.Join(t.TempDir(), "out.zip")
	if err := c.download(context.Background(), io.Discard, srv.URL, "out.zip", dst); err != nil {
		t.Fatalf("download failed (short client timeout leaked into large-asset path?): %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != body {
		t.Fatalf("downloaded %q, want %q", got, body)
	}
}

// TestDownload_NonTTYProgress proves a non-interactive writer (a bytes.Buffer is
// not an *os.File, so it's non-TTY) gets a plain start line plus a final done
// line and NO carriage returns, while the bytes still land on disk correctly.
func TestDownload_NonTTYProgress(t *testing.T) {
	const body = "release-zip-bytes-payload"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(body)) // net/http sets Content-Length for a known body
	}))
	t.Cleanup(srv.Close)

	orig := releaseRepo
	releaseRepo = "owner/repo"
	t.Cleanup(func() { releaseRepo = orig })

	c := &commandContext{deps: Deps{}.withDefaults()}
	dst := filepath.Join(t.TempDir(), "out.zip")

	var buf bytes.Buffer
	if err := c.download(context.Background(), &buf, srv.URL, "agent-orchestrator.zip", dst); err != nil {
		t.Fatalf("download failed: %v", err)
	}

	// Bytes on disk are intact.
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != body {
		t.Fatalf("downloaded %q, want %q", got, body)
	}

	out := buf.String()
	if strings.Contains(out, "\r") {
		t.Fatalf("non-TTY progress must not emit carriage returns, got %q", out)
	}
	// Start line: asset name, size, and repo are all present.
	if !strings.Contains(out, "Downloading Agent Orchestrator (agent-orchestrator.zip, ") {
		t.Fatalf("missing start line in %q", out)
	}
	if !strings.Contains(out, "from owner/repo...") {
		t.Fatalf("start line missing repo in %q", out)
	}
	// Done line is present (the only per-copy line off a TTY).
	if !strings.Contains(out, "Downloaded ") {
		t.Fatalf("missing done line in %q", out)
	}
}

// TestDownload_NoContentLengthOmitsSize proves the start line drops the size
// segment when the server omits Content-Length, and still reports transferred
// bytes on the done line.
func TestDownload_NoContentLengthOmitsSize(t *testing.T) {
	const body = "streamed-bytes"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		// Chunked transfer (no Content-Length): flush so the header omits length.
		w.Header().Set("Transfer-Encoding", "chunked")
		_, _ = w.Write([]byte(body))
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
	}))
	t.Cleanup(srv.Close)

	c := &commandContext{deps: Deps{}.withDefaults()}
	dst := filepath.Join(t.TempDir(), "out.bin")

	var buf bytes.Buffer
	if err := c.download(context.Background(), &buf, srv.URL, "asset.bin", dst); err != nil {
		t.Fatalf("download failed: %v", err)
	}
	out := buf.String()
	// No "~<size>)" segment when Content-Length is absent.
	if strings.Contains(out, "~") {
		t.Fatalf("size segment should be omitted without Content-Length, got %q", out)
	}
	if !strings.Contains(out, "Downloading Agent Orchestrator (asset.bin) from") {
		t.Fatalf("unexpected start line in %q", out)
	}
	if !strings.Contains(out, "Downloaded ") {
		t.Fatalf("missing done line in %q", out)
	}
}

func TestHumanBytes(t *testing.T) {
	cases := map[int64]string{
		0:         "0 B",
		512:       "512 B",
		1024:      "1.0 KiB",
		1536:      "1.5 KiB",
		314572800: "300.0 MiB",
	}
	for n, want := range cases {
		if got := humanBytes(n); got != want {
			t.Errorf("humanBytes(%d) = %q, want %q", n, got, want)
		}
	}
}

// swapPreferredAppPath replaces the preferred-location seam and returns a
// restore func.
func swapPreferredAppPath(fn func() string) func() {
	orig := preferredAppPath
	preferredAppPath = fn
	return func() { preferredAppPath = orig }
}

// swapScanLocations replaces the scan-location seam and returns a restore func.
func swapScanLocations(fn func() []string) func() {
	orig := appScanLocations
	appScanLocations = fn
	return func() { appScanLocations = orig }
}

func TestCLIInstallKindForPath(t *testing.T) {
	for _, tc := range []struct {
		path, want string
	}{
		{"/usr/local/lib/node_modules/@aoagents/ao/bin/ao", "npm"},
		{"/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao", "app"},
		{`C:\Users\me\AppData\Local\Programs\Agent Orchestrator\resources\daemon\ao.exe`, "app"},
		{"/usr/lib/agent-orchestrator/resources/daemon/ao", "app"},
		{"/home/me/go/bin/ao", ""},
	} {
		if got := cliInstallKindForPath(tc.path); got != tc.want {
			t.Errorf("cliInstallKindForPath(%q) = %q, want %q", tc.path, got, tc.want)
		}
	}
}

// The "npm `ao` is just its launcher" notice is only true for the npm package.
func TestPrintDeprecationNoticeMatchesInstallSource(t *testing.T) {
	c := &commandContext{}
	var npm, app bytes.Buffer
	c.printDeprecationNotice(&npm, "npm")
	c.printDeprecationNotice(&app, "app")
	if !strings.Contains(npm.String(), "npm `ao` is just its launcher") {
		t.Fatalf("npm notice = %q", npm.String())
	}
	if strings.Contains(app.String(), "npm") || !strings.Contains(app.String(), "runs the daemon this `ao` talks to") {
		t.Fatalf("app-bundled notice = %q", app.String())
	}
}

// startClock advances only when the code under test sleeps, so a readiness
// wait with a 30 s budget finishes instantly.
type startClock struct{ now time.Time }

func (f *startClock) Now() time.Time        { return f.now }
func (f *startClock) Sleep(d time.Duration) { f.now = f.now.Add(d) }

func TestWaitForDaemonReady(t *testing.T) {
	t.Run("stopped daemon is reported after the budget", func(t *testing.T) {
		setConfigEnv(t)
		clock := &startClock{now: time.Unix(1000, 0)}
		c := &commandContext{deps: Deps{Now: clock.Now, Sleep: clock.Sleep}.withDefaults()}
		st := c.waitForDaemonReady(context.Background(), 3*time.Second)
		if st.State != stateStopped {
			t.Fatalf("state = %q, want stopped", st.State)
		}
		if waited := clock.now.Sub(time.Unix(1000, 0)); waited < 3*time.Second {
			t.Fatalf("gave up after %s, want the full budget", waited)
		}
		var out bytes.Buffer
		printStartDaemonStatus(&out, st, 3*time.Second)
		for _, want := range []string{"The app is open, but its daemon is not ready after 3s (stopped)", "`ao status`", "`ao doctor`"} {
			if !strings.Contains(out.String(), want) {
				t.Fatalf("not-ready message missing %q:\n%s", want, out.String())
			}
		}
	})
	t.Run("ready daemon returns at once", func(t *testing.T) {
		cfg := setConfigEnv(t)
		newFakeDaemon(t, cfg, daemonmeta.ServiceName, hiddenDaemonPID, http.StatusOK)
		clock := &startClock{now: time.Unix(1000, 0)}
		c := &commandContext{deps: Deps{
			Now: clock.Now, Sleep: clock.Sleep, HTTPClient: &http.Client{},
			ProcessAlive: func(int) bool { return true },
		}.withDefaults()}
		st := c.waitForDaemonReady(context.Background(), 30*time.Second)
		if st.State != stateReady {
			t.Fatalf("state = %q (%s), want ready", st.State, st.Error)
		}
		if !clock.now.Equal(time.Unix(1000, 0)) {
			t.Fatalf("slept %s before a ready daemon", clock.now.Sub(time.Unix(1000, 0)))
		}
		var out bytes.Buffer
		printStartDaemonStatus(&out, st, 30*time.Second)
		if !strings.Contains(out.String(), "Orchestrator is running; its daemon is ready on port") {
			t.Fatalf("ready message = %q", out.String())
		}
	})
}

// An installed app opened through the app-bundled `ao` (the Homebrew cask's)
// must not be told it came from npm: no npm notice, no --installed-via flag,
// and the daemon's state is reported.
func TestRunStart_InstalledAppFromBundledCLI(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("exercises the darwin `open` path")
	}
	setConfigEnv(t)
	bundle := makeBundle(t, appBundleName)
	t.Cleanup(swapPreferredAppPath(func() string { return bundle }))
	t.Cleanup(swapScanLocations(func() []string { return nil }))
	var openArgs []string
	clock := &startClock{now: time.Unix(1000, 0)}
	out, errOut, err := executeCLI(t, Deps{
		Executable: func() (string, error) {
			return "/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao", nil
		},
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			if name == "open" {
				openArgs = args
			}
			return nil, nil
		},
		Now: clock.Now, Sleep: clock.Sleep,
	}, "start")
	if err != nil {
		t.Fatalf("start failed: %v\nstderr=%s", err, errOut)
	}
	if !reflect.DeepEqual(openArgs, []string{bundle}) {
		t.Fatalf("open args = %v, want just the bundle", openArgs)
	}
	if strings.Contains(out, "npm") {
		t.Fatalf("app-bundled ao printed the npm notice:\n%s", out)
	}
	if !strings.Contains(out, "its daemon is not ready after 30s (stopped)") {
		t.Fatalf("stopped daemon not reported with the time waited:\n%s", out)
	}

	out, _, err = executeCLI(t, Deps{
		CommandOutput: func(context.Context, string, ...string) ([]byte, error) { return nil, nil },
		Now:           clock.Now, Sleep: clock.Sleep,
	}, "start", "--json", "--no-wait")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, `"daemon"`) || !strings.Contains(out, `"opened": true`) {
		t.Fatalf("--no-wait --json = %s", out)
	}
}

// A launch that failed must not claim the app was opened; the manual-open
// path is printed instead.
func TestRunStart_FailedLaunchDoesNotSayOpened(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("a failed detached launch reports not-opened only on linux/windows")
	}
	setConfigEnv(t)
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	bundle := makeBundle(t, "agent-orchestrator.AppImage")
	t.Cleanup(swapPreferredAppPath(func() string { return bundle }))
	t.Cleanup(swapScanLocations(func() []string { return nil }))
	out, errOut, err := executeCLI(t, Deps{
		Executable: func() (string, error) { return "/usr/lib/agent-orchestrator/resources/daemon/ao", nil },
		CommandOutput: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			if len(args) > 0 && args[0] == "query" {
				return []byte(linuxDesktopEntryName + "\n"), nil
			}
			return nil, nil
		},
		StartProcess: func(processStartConfig) error { return os.ErrPermission },
	}, "start")
	if err != nil {
		t.Fatalf("start failed: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(out, "Opened the Orchestrator desktop app") || !strings.Contains(out, "Could not open the app automatically") {
		t.Fatalf("failed launch output = %q", out)
	}
}

// A wait the caller cancelled (Ctrl-C from a wrapper, a timeout) says nothing
// about the daemon, so `ao start` must not claim it waited the full budget.
func TestRunStart_CancelledWaitPrintsNoDaemonVerdict(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("exercises the darwin `open` path")
	}
	setConfigEnv(t)
	bundle := makeBundle(t, appBundleName)
	t.Cleanup(swapPreferredAppPath(func() string { return bundle }))
	t.Cleanup(swapScanLocations(func() []string { return nil }))
	clock := &startClock{now: time.Unix(1000, 0)}
	var out, errOut bytes.Buffer
	cmd := NewRootCommand(Deps{
		Out: &out, Err: &errOut,
		CommandOutput: func(context.Context, string, ...string) ([]byte, error) { return nil, nil },
		Now:           clock.Now, Sleep: clock.Sleep,
	})
	cmd.SetArgs([]string{"start"})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := cmd.ExecuteContext(ctx); err != nil {
		t.Fatalf("start failed: %v\nstderr=%s", err, errOut.String())
	}
	if strings.Contains(out.String(), "not ready after") || strings.Contains(out.String(), "is ready on port") {
		t.Fatalf("cancelled wait printed a daemon verdict:\n%s", out.String())
	}
	if waited := clock.now.Sub(time.Unix(1000, 0)); waited >= startDaemonWait {
		t.Fatalf("cancelled wait still ran the full budget (%s)", waited)
	}

	// --json leaves the daemon fields out too, instead of reporting the last
	// probe of a wait nobody finished.
	out.Reset()
	cmd = NewRootCommand(Deps{
		Out: &out, Err: &errOut,
		CommandOutput: func(context.Context, string, ...string) ([]byte, error) { return nil, nil },
		Now:           clock.Now, Sleep: clock.Sleep,
	})
	cmd.SetArgs([]string{"start", "--json"})
	if err := cmd.ExecuteContext(ctx); err != nil {
		t.Fatalf("start --json failed: %v\nstderr=%s", err, errOut.String())
	}
	if strings.Contains(out.String(), `"daemon"`) || strings.Contains(out.String(), `"daemonError"`) || !strings.Contains(out.String(), `"opened": true`) {
		t.Fatalf("cancelled --json wait = %s", out.String())
	}
}

// A first launch can fail after `ao start` downloaded the app. The next run
// finds that copy (not fetched this time) and must still record npm-bootstrap,
// or the app would detect and record the bare dmg/AppImage instead.
func TestDownloadedByStart(t *testing.T) {
	setConfigEnv(t)
	stateDir, err := aoStateDir()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path string
		want bool
	}{
		{filepath.Join(stateDir, "staging", appBundleName), runtime.GOOS != "windows"},
		{filepath.Join(stateDir, "agent-orchestrator.AppImage"), runtime.GOOS != "windows"},
		{stateDir, false},
		{stateDir + "-other/" + appBundleName, false},
		{filepath.Join(filepath.Dir(stateDir), appBundleName), false},
		{"/Applications/" + appBundleName, false},
		{"", false},
	} {
		if got := downloadedByStart(tc.path); got != tc.want {
			t.Errorf("downloadedByStart(%q) = %t, want %t", tc.path, got, tc.want)
		}
	}
}

func TestRunStart_RecordsNpmBootstrapForAnEarlierDownload(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("exercises the darwin `open` path")
	}
	setConfigEnv(t)
	stateDir, err := aoStateDir()
	if err != nil {
		t.Fatal(err)
	}
	bundle := filepath.Join(stateDir, "staging", appBundleName)
	if err := os.MkdirAll(bundle, 0o750); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(swapPreferredAppPath(func() string { return bundle }))
	t.Cleanup(swapScanLocations(func() []string { return nil }))
	var openArgs []string
	clock := &startClock{now: time.Unix(1000, 0)}
	_, errOut, err := executeCLI(t, Deps{
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			if name == "open" {
				openArgs = args
			}
			return nil, nil
		},
		Now: clock.Now, Sleep: clock.Sleep,
	}, "start", "--no-wait")
	if err != nil {
		t.Fatalf("start failed: %v\nstderr=%s", err, errOut)
	}
	if want := []string{bundle, "--args", "--installed-via=npm-bootstrap"}; !reflect.DeepEqual(openArgs, want) {
		t.Fatalf("open args = %v, want %v", openArgs, want)
	}
}

// A mount path goes away when the AppImage exits, so it must never be registered (2026-12-09).
func TestStableLinuxAppPath(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	appImage := filepath.Join(dir, "agent-orchestrator.AppImage")
	if err := os.WriteFile(appImage, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	mount := "/tmp/.mount_agentaacDpP/agent-orchestrator"

	t.Setenv("APPIMAGE", "")
	if got := stableLinuxAppPath(ctx, appImage); got != appImage {
		t.Fatalf("a stable path = %q, want it unchanged", got)
	}
	if got := stableLinuxAppPath(ctx, "/opt/Agent Orchestrator/agent-orchestrator"); got != "/opt/Agent Orchestrator/agent-orchestrator" {
		t.Fatalf("an installed binary = %q, want it unchanged", got)
	}
	if got := stableLinuxAppPath(ctx, mount); got != "" {
		t.Fatalf("a mount path with no APPIMAGE = %q, want none", got)
	}
	t.Setenv("APPIMAGE", appImage)
	if got := stableLinuxAppPath(ctx, mount); got != appImage {
		t.Fatalf("a mount path with APPIMAGE = %q, want the .AppImage file", got)
	}
	t.Setenv("APPIMAGE", filepath.Join(dir, "gone.AppImage"))
	if got := stableLinuxAppPath(ctx, mount); got != "" {
		t.Fatalf("a mount path with a missing APPIMAGE = %q, want none", got)
	}
	t.Setenv("APPIMAGE", "/tmp/.mount_other/agent-orchestrator.AppImage")
	if got := stableLinuxAppPath(ctx, mount); got != "" {
		t.Fatalf("an APPIMAGE inside a mount = %q, want none", got)
	}
	if isAppImageMountPath("/opt/app/.mountain/agent-orchestrator") {
		t.Fatal("a directory merely starting with .mount is not an AppImage mount")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if got := stableLinuxAppPath(cancelled, appImage); got != "" {
		t.Fatalf("a cancelled lookup = %q, want none", got)
	}
}

// GLib decodes the string escapes before the quoting rule, so $ needs \\$ and a backslash four.
func TestDesktopExecPath_QuotesOnlyWhenNeeded(t *testing.T) {
	for in, want := range map[string]string{
		"/home/dev/Apps/AO-1.0_x64.AppImage":    "/home/dev/Apps/AO-1.0_x64.AppImage",
		"/home/dev/My Apps/AO.AppImage":         `"/home/dev/My Apps/AO.AppImage"`,
		"/home/dev/d$x/AO.AppImage":             `"/home/dev/d\\$x/AO.AppImage"`,
		`/home/dev/a\b/AO.AppImage`:             `"/home/dev/a\\\\b/AO.AppImage"`,
		"/home/dev/say \"hi\"/AO.AppImage":      `"/home/dev/say \\"hi\\"/AO.AppImage"`,
		"/home/dev/`x`/AO.AppImage":             "\"/home/dev/\\\\`x\\\\`/AO.AppImage\"",
		"/tmp/Agent Orchestrator 100%.AppImage": `"/tmp/Agent Orchestrator 100%%.AppImage"`,
	} {
		if got := desktopExecPath(in); got != want {
			t.Errorf("desktopExecPath(%q) = %s, want %s", in, got, want)
		}
	}
}

func TestIsAppImageFile(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, header []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, append(header, make([]byte, 32)...), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	elf := []byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0}
	if !isAppImageFile(write("type2.AppImage", append(append([]byte{}, elf...), 'A', 'I', 2))) {
		t.Fatal("a type 2 AppImage was not recognised")
	}
	if isAppImageFile(write("agent-orchestrator", append(append([]byte{}, elf...), 0, 0, 0))) {
		t.Fatal("a plain ELF binary (deb/rpm) was taken for an AppImage")
	}
	if isAppImageFile(write("short", []byte{0x7f, 'E'})) || isAppImageFile(filepath.Join(dir, "missing")) {
		t.Fatal("a short or missing file was taken for an AppImage")
	}
}

// makeAppImage writes a file with the AppImage magic, which is all isAppImageFile reads.
func makeAppImage(t *testing.T, path string) {
	t.Helper()
	header := []byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0, 'A', 'I', 2}
	if err := os.WriteFile(path, append(header, make([]byte, 32)...), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestRunStart_RegistersOnlyAnAppImageAndNeverFails(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the URL handler is registered only on linux")
	}
	setConfigEnv(t)
	t.Setenv("APPIMAGE", "")
	run := func(t *testing.T, bundle string, query []byte, queryErr error) ([][]string, string) {
		t.Helper()
		t.Setenv("XDG_DATA_HOME", t.TempDir())
		t.Cleanup(swapPreferredAppPath(func() string { return bundle }))
		t.Cleanup(swapScanLocations(func() []string { return nil }))
		var commands [][]string
		_, errOut, err := executeCLI(t, Deps{
			Executable: func() (string, error) { return "/usr/lib/agent-orchestrator/resources/daemon/ao", nil },
			CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
				commands = append(commands, append([]string{name}, args...))
				if len(args) > 0 && args[0] == "query" {
					return query, queryErr
				}
				return nil, nil
			},
			StartProcess: func(processStartConfig) error { return os.ErrPermission },
		}, "start")
		if err != nil {
			t.Fatalf("start failed: %v\nstderr=%s", err, errOut)
		}
		return commands, errOut
	}

	t.Run("an AppImage is registered, world-readable like the app writes it", func(t *testing.T) {
		appImage := filepath.Join(t.TempDir(), "agent-orchestrator.AppImage")
		makeAppImage(t, appImage)
		commands, _ := run(t, appImage, []byte(linuxDesktopEntryName+"\n"), nil)
		if len(commands) != 4 {
			t.Fatalf("commands = %#v, want default and query for ao-app and ao", commands)
		}
		info, err := os.Stat(filepath.Join(os.Getenv("XDG_DATA_HOME"), "applications", linuxDesktopEntryName))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o644 {
			t.Fatalf("entry mode = %v, want 0644 like the app writes", info.Mode().Perm())
		}
	})
	t.Run("a deb/rpm binary keeps its package's registration", func(t *testing.T) {
		binary := filepath.Join(t.TempDir(), "agent-orchestrator")
		if err := os.WriteFile(binary, []byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0, 0, 0, 0, 0}, 0o755); err != nil {
			t.Fatal(err)
		}
		if commands, _ := run(t, binary, nil, nil); len(commands) != 0 {
			t.Fatalf("registered a packaged binary: %#v", commands)
		}
	})
	t.Run("an AppImage whose path a desktop entry cannot launch is skipped", func(t *testing.T) {
		appImage := filepath.Join(t.TempDir(), "Agent Orchestrator 100%.AppImage")
		makeAppImage(t, appImage)
		commands, errOut := run(t, appImage, nil, nil)
		if len(commands) != 0 || !strings.Contains(errOut, "cannot launch") {
			t.Fatalf("commands = %#v, stderr = %q; want it skipped and explained", commands, errOut)
		}
	})
	t.Run("a failed registration warns and start goes on", func(t *testing.T) {
		appImage := filepath.Join(t.TempDir(), "agent-orchestrator.AppImage")
		makeAppImage(t, appImage)
		_, errOut := run(t, appImage, []byte("other.desktop\n"), nil)
		if !strings.Contains(errOut, "Could not register the ao-app:// link handler") {
			t.Fatalf("stderr = %q, want the failure reported", errOut)
		}
	})
}

func TestRunStart_NeverRegistersATemporaryAppImageMount(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the URL handler is registered only on linux")
	}
	setConfigEnv(t)
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("APPIMAGE", "")
	mountDir := filepath.Join(t.TempDir(), ".mount_agentaacDpP")
	if err := os.MkdirAll(mountDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bundle := filepath.Join(mountDir, "agent-orchestrator")
	if err := os.WriteFile(bundle, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(swapPreferredAppPath(func() string { return bundle }))
	t.Cleanup(swapScanLocations(func() []string { return nil }))
	var commands [][]string
	_, errOut, err := executeCLI(t, Deps{
		Executable: func() (string, error) { return "/usr/lib/agent-orchestrator/resources/daemon/ao", nil },
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			commands = append(commands, append([]string{name}, args...))
			return nil, nil
		},
		// The launch is beside the point; failing it skips waiting for a daemon.
		StartProcess: func(processStartConfig) error { return os.ErrPermission },
	}, "start")
	if err != nil {
		t.Fatalf("start failed: %v\nstderr=%s", err, errOut)
	}
	if len(commands) != 0 {
		t.Fatalf("registered a temporary mount path: %#v", commands)
	}
	if !strings.Contains(errOut, "Skipped the ao-app:// link handler") {
		t.Fatalf("stderr = %q, want the skip explained", errOut)
	}
	if _, err := os.Stat(filepath.Join(os.Getenv("XDG_DATA_HOME"), "applications", linuxDesktopEntryName)); !os.IsNotExist(err) {
		t.Fatalf("wrote a desktop entry for a temporary mount (stat err %v)", err)
	}
}

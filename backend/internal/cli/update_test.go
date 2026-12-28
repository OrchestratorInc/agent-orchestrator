package cli

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestUpdateRunsTheInstallerForAHostInstall(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the CLI installer supports macOS and Linux")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	release := filepath.Join(home, ".ao", "host", "releases", "20261211000000-1")
	daemonDir := filepath.Join(release, "resources", "daemon")
	if err := os.MkdirAll(daemonDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(daemonDir, "ao"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(home, ".ao", "host", "current")
	if err := os.Symlink(release, current); err != nil {
		t.Fatal(err)
	}
	appAO := filepath.Join(home, "app-ao")
	if err := os.WriteFile(appAO, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	retainedAO := filepath.Join(home, ".ao", "host", "releases", "20261210000000-1", "resources", "daemon", "ao")
	if err := os.MkdirAll(filepath.Dir(retainedAO), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(retainedAO, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	hostAO := filepath.Join(current, "resources", "daemon", "ao")

	service := filepath.Join(home, ".config", "systemd", "user", "ao-self-hosted.service")
	if runtime.GOOS == "darwin" {
		service = filepath.Join(home, "Library", "LaunchAgents", "dev.aoagents.self-hosted.plist")
	}

	for _, tc := range []struct {
		name, exe, version string
		selfHosted         bool
		want               []string
		wantErr            string
	}{
		{"stable", hostAO, "0.15.20", false, []string{"-c", updateScript, "ao-update", installScriptURL, "sh"}, ""},
		{"nightly", hostAO, "0.15.20-nightly.202612110641", false, []string{"-c", updateScript, "ao-update", installScriptURL, "sh", "--nightly"}, ""},
		{"retained release of a nightly", retainedAO, "0.15.20-nightly.202612110641", false, []string{"-c", updateScript, "ao-update", installScriptURL, "sh", "--nightly"}, ""},
		{"app", appAO, "0.15.20", false, nil, "update the app"},
		{"self-hosted", hostAO, "0.15.20", true, []string{"-c", updateScript, "ao-update", selfHostedScriptURL, "bash", "--upgrade"}, ""},
		{"self-hosted nightly", hostAO, "0.15.20-nightly.202612110641", true, []string{"-c", updateScript, "ao-update", selfHostedScriptURL, "bash", "--upgrade", "--nightly"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.selfHosted {
				if err := os.MkdirAll(filepath.Dir(service), 0o750); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(service, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Remove(service) })
			}
			var got []string
			err := executeWithDeps(Deps{
				Out:        io.Discard,
				Err:        io.Discard,
				Executable: func() (string, error) { return tc.exe, nil },
				CommandOutput: func(_ context.Context, name string, _ ...string) ([]byte, error) {
					if name != hostAO {
						t.Errorf("read the version of %q, want %q", name, hostAO)
					}
					return []byte(tc.version), nil
				},
				RunInteractiveCommand: func(_ context.Context, name, _ string, args []string, _ io.Reader, _, _ io.Writer) error {
					if name != "sh" {
						t.Errorf("ran %q, want sh", name)
					}
					got = args
					return nil
				},
			}, []string{"update"})
			if tc.wantErr == "" && err != nil {
				t.Fatal(err)
			}
			if tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
				t.Fatalf("err = %v, want %q", err, tc.wantErr)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("args = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestUpdateScriptFailsWhenCurlDownloadsNothing(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the CLI installer supports macOS and Linux")
	}
	for _, tc := range []struct {
		name, curl string
		want       int
	}{
		{"failed download with exit 0", "exit 0", 1},
		{"failed download", "exit 22", 22},
		{"installer runs", "echo 'exit 7'", 7},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin := t.TempDir()
			if err := os.WriteFile(filepath.Join(bin, "curl"), []byte("#!/bin/sh\n"+tc.curl+"\n"), 0o700); err != nil { //nolint:gosec // A test stub has to be executable.
				t.Fatal(err)
			}
			t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
			cmd := exec.CommandContext(t.Context(), "sh", "-c", updateScript, "ao-update", installScriptURL, "sh")
			_ = cmd.Run()
			if got := cmd.ProcessState.ExitCode(); got != tc.want {
				t.Fatalf("exit code = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestUpdateUsesThePowerShellInstallerOnWindows(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	release := filepath.Join(home, ".ao", "host", "releases", "0.16.2")
	daemonDir := filepath.Join(release, "resources", "daemon")
	if err := os.MkdirAll(daemonDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(daemonDir, "ao.exe"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(home, ".ao", "host", "current")
	if err := os.Symlink(release, current); err != nil {
		t.Skipf("links are unavailable here: %v", err)
	}
	hostAO := filepath.Join(current, "resources", "daemon", "ao.exe")
	old := updateGOOS
	updateGOOS = "windows"
	t.Cleanup(func() { updateGOOS = old })

	for _, tc := range []struct {
		name, version string
		installerArgs []string
	}{
		{"stable", "0.16.2", nil},
		{"nightly", "0.16.2-nightly.202612110641", []string{"-Nightly"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gotName string
			var gotArgs []string
			err := executeWithDeps(Deps{
				Out:        io.Discard,
				Err:        io.Discard,
				Executable: func() (string, error) { return hostAO, nil },
				CommandOutput: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
					return []byte(tc.version), nil
				},
				RunInteractiveCommand: func(_ context.Context, name, _ string, args []string, _ io.Reader, _, _ io.Writer) error {
					gotName, gotArgs = name, args
					return nil
				},
			}, []string{"update"})
			if err != nil {
				t.Fatal(err)
			}
			if gotName != "powershell.exe" {
				t.Fatalf("ran %q, want powershell.exe", gotName)
			}
			want := []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", powerShellCommand(updatePowerShellScript, installPowerShellURL, tc.installerArgs)}
			if !slices.Equal(gotArgs, want) {
				t.Fatalf("args = %q, want %q", gotArgs, want)
			}
		})
	}
}

func TestPowerShellCommandTextBindsTheInstallerArguments(t *testing.T) {
	command := powerShellCommand(updatePowerShellScript, installPowerShellURL, []string{"-Nightly"})
	// -Command runs this text; the URL and flags are arguments to the script
	// block, not trailing argv that Windows PowerShell would ignore.
	if !strings.HasPrefix(command, "& { param([string]$installerUrl, [string[]]$installerArgs)") {
		t.Fatalf("command does not open with a script block that declares its parameters: %q", command)
	}
	if !strings.Contains(command, "'"+installPowerShellURL+"' @('-Nightly')") {
		t.Fatalf("command does not pass the installer URL and flags as script block arguments: %q", command)
	}
	if strings.Contains(command, "$args") {
		t.Fatalf("command still reads $args, which -Command does not bind: %q", command)
	}
	if stable := powerShellCommand(updatePowerShellScript, installPowerShellURL, nil); !strings.HasSuffix(stable, "'"+installPowerShellURL+"' @()") {
		t.Fatalf("stable command does not end with the installer URL and an empty argument list: %q", stable)
	}
}

func TestPowerShellCommandBindsParametersOnWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("requires Windows PowerShell")
	}
	command := powerShellCommand(`Write-Output ($installerUrl + "|" + ($installerArgs -join ","))`, "https://example.invalid/install.ps1", []string{"-Nightly"})
	output, err := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command).CombinedOutput()
	if err != nil {
		t.Fatalf("PowerShell command failed: %v\n%s", err, output)
	}
	if strings.TrimSpace(string(output)) != "https://example.invalid/install.ps1|-Nightly" {
		t.Fatalf("PowerShell bound unexpected parameters: %q", output)
	}
}

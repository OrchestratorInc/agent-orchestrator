//go:build windows

package process

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestCommandContextHidesConsoleWindow(t *testing.T) {
	cmd := CommandContext(context.Background(), "git", "--version")
	if cmd.SysProcAttr == nil {
		t.Fatal("SysProcAttr = nil, want hidden Windows process attributes")
	}
	if got := cmd.SysProcAttr.CreationFlags; got&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("CreationFlags = %#x, want CREATE_NO_WINDOW", got)
	}
	if !cmd.SysProcAttr.HideWindow {
		t.Fatal("HideWindow = false, want true")
	}
}

func TestCommandContextRunsBatchFileWithoutConsole(t *testing.T) {
	script := filepath.Join(t.TempDir(), "console-probe.cmd")
	contents := "@echo off\r\n\"%~1\" -test.run=TestHiddenConsoleHelper\r\n"
	if err := os.WriteFile(script, []byte(contents), 0o600); err != nil {
		t.Fatalf("write batch probe: %v", err)
	}

	cmd := CommandContext(t.Context(), script, os.Args[0])
	cmd.Env = append(os.Environ(), "AO_HIDDEN_CONSOLE_HELPER=1")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("run batch probe: %v\n%s", err, output)
	}
}

func TestHiddenConsoleHelper(t *testing.T) {
	if os.Getenv("AO_HIDDEN_CONSOLE_HELPER") != "1" {
		return
	}
	getConsoleWindow := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetConsoleWindow")
	window, _, callErr := getConsoleWindow.Call()
	if window != 0 {
		fmt.Fprintf(os.Stderr, "helper inherited console window %#x: %v\n", window, callErr)
		os.Exit(1)
	}
}

func TestCommandDesktopPowerShellProbe(t *testing.T) {
	profile := filepath.Join(t.TempDir(), "profile.ps1")
	script := "\ufeff" + `[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(850)
$oldPath = $env:PATH
Remove-Item Env:PATH
$env:PATH = 'C:\Grüße\bin;' + $oldPath
`
	if err := os.WriteFile(profile, []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := CommandContext(t.Context(), "node.exe", "--experimental-strip-types", "--input-type=module", "-e", `
import {resolveWindowsShellProbe, resolveShellEnvWithSpec} from './src/shared/shell-env.ts';
import {createLoginShellRunner} from './src/main/login-shell-runner.ts';
import {strict as assert} from 'node:assert';
for (const kind of ['powershell', 'pwsh']) {
    const probe = resolveWindowsShellProbe({kind}, process.env, name => name);
    probe.args[2] = '. $env:AO_TEST_PROFILE; ' + probe.args[2];
    const env = await resolveShellEnvWithSpec(probe, createLoginShellRunner(15000));
    assert.equal(env?.PATH?.split(';')[0], 'C:\\Grüße\\bin', kind + ' CP850 profile path');
}
`)
	cmd.Dir = filepath.Join("..", "..", "..", "frontend")
	cmd.Env = append(os.Environ(), "AO_TEST_PROFILE="+profile)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("run PowerShell login probe: %v\n%s", err, output)
	}
}

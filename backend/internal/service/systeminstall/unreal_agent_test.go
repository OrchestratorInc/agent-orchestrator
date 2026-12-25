package systeminstall

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUnrealAgentInstallsFromItsHomebrewTap(t *testing.T) {
	plan := newTestService("linux", "brew").planAgent(TargetUnreal)
	if got := strings.Join(plan.Command, " "); plan.Unsupported || got != "brew install --cask unreallabsai/tap/unreal-agent" {
		t.Fatalf("plan = %#v", plan)
	}
	if plan.DocsURL != "https://github.com/unreallabsai/unreal-agent" {
		t.Fatalf("docs URL = %q", plan.DocsURL)
	}
	if windows := newTestService("windows", "winget").planAgent(TargetUnreal); !windows.Unsupported || len(windows.Command) != 0 {
		t.Fatalf("windows plan = %#v, want it unavailable", windows)
	}
}

func TestUnrealAgentVersionComesFromItsTerminalProgram(t *testing.T) {
	dir := t.TempDir()
	runner, terminal := filepath.Join(dir, "unreal-agent-runner"), filepath.Join(dir, "unreal-agent-tui")
	if got := versionCommand(TargetUnreal, runner); got[0] != runner {
		t.Fatalf("version command = %q, want the runner when it is installed alone", got)
	}
	if err := os.WriteFile(terminal, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(versionCommand(TargetUnreal, runner), " "); got != terminal+" -version" {
		t.Fatalf("version command = %q", got)
	}
	banner := "unreal-agent-tui 0.3.1 (commit 55747f5f449c07cf76b3a0747370b5817aa52d5b, built 2026-10-06T16:38:03Z)"
	if got, ok := versionSchemeFor(TargetUnreal).find(installedVersionText(TargetUnreal, runner, banner)); !ok || got.display != "0.3.1" {
		t.Fatalf("installed version = %q, %t", got.display, ok)
	}
}

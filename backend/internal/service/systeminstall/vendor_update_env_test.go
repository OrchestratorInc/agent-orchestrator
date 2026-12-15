package systeminstall

import (
	"context"
	"io"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type recordedInstallCommands struct{ ran []ports.InstallCommand }

func (r *recordedInstallCommands) RunInstall(_ context.Context, command ports.InstallCommand, _, _ io.Writer) error {
	r.ran = append(r.ran, command)
	return nil
}

// `droid update` exits 0 without updating when Droid's own auto-update switch
// is off, so the update the user asked for turns it back on.
func TestDroidUpdateTurnsDroidsAutoUpdateBackOn(t *testing.T) {
	s := newTestService("darwin")
	recorder := &recordedInstallCommands{}
	s.installCommands = recorder
	plan := Plan{Target: TargetDroid, Method: "official-installer", Command: []string{"/Users/me/.local/bin/droid", "update"}}
	job := &Job{Target: TargetDroid, Method: "official-installer", Status: StatusInstalling}
	s.runAgentOperation(context.Background(), plan, AgentOperationUpdate, job, nil)
	if len(recorder.ran) != 1 || !slices.Contains(recorder.ran[0].Env, "FACTORY_DROID_AUTO_UPDATE_ENABLED=true") {
		t.Fatalf("droid update ran %+v, want FACTORY_DROID_AUTO_UPDATE_ENABLED=true", recorder.ran)
	}
}

// Codex's Windows installer and `codex update` extract with tar; Git for
// Windows' GNU tar ahead of System32 cannot read the archive.
func TestWindowsCodexOfficialJobsPutSystemToolsFirstOnPath(t *testing.T) {
	previous := windowsSystemDirectory
	windowsSystemDirectory = func() string { return `C:\Windows\system32` }
	t.Cleanup(func() { windowsSystemDirectory = previous })
	t.Setenv("PATH", `C:\Program Files\Git\usr\bin;C:\WINDOWS\System32;C:\Users\me\bin`)
	wantPath := `PATH=C:\Windows\system32;C:\Program Files\Git\usr\bin;C:\Users\me\bin`

	s := newTestService("windows")
	recorder := &recordedInstallCommands{}
	s.installCommands = recorder
	update := Plan{Target: TargetCodex, Method: "official-installer", Command: []string{`C:\Users\me\.codex\bin\codex.exe`, "update"}}
	s.runAgentOperation(context.Background(), update, AgentOperationUpdate, &Job{Target: TargetCodex, Method: "official-installer", Status: StatusInstalling}, nil)
	if len(recorder.ran) != 1 || !slices.Contains(recorder.ran[0].Env, wantPath) {
		t.Fatalf("codex update ran %+v, want %s", recorder.ran, wantPath)
	}

	var scripts []ports.InstallScriptCommand
	s.installScripts = installScriptRunnerFunc(func(_ context.Context, command ports.InstallScriptCommand, _, _ io.Writer) (ports.InstallScriptResult, error) {
		scripts = append(scripts, command)
		return ports.InstallScriptResult{}, nil
	})
	install := Plan{Target: TargetCodex, Method: "official-installer", Script: &ports.InstallScriptCommand{URL: "https://chatgpt.com/codex/install.ps1", Interpreter: []string{"powershell.exe"}}}
	s.runAgentOperation(context.Background(), install, AgentOperationInstall, &Job{Target: TargetCodex, Method: "official-installer", Status: StatusInstalling}, nil)
	if len(scripts) != 1 || !slices.Contains(scripts[0].Env, wantPath) {
		t.Fatalf("codex install ran %+v, want %s", scripts, wantPath)
	}

	recorder.ran = nil
	npm := Plan{Target: TargetCodex, Method: "npm", Command: []string{"npm", "install", "-g", "@openai/codex"}}
	s.runAgentOperation(context.Background(), npm, AgentOperationInstall, &Job{Target: TargetCodex, Method: "npm", Status: StatusInstalling}, nil)
	for _, command := range recorder.ran {
		for _, entry := range command.Env {
			if strings.HasPrefix(entry, "PATH=") {
				t.Fatalf("npm install overrode PATH: %+v", command)
			}
		}
	}
}

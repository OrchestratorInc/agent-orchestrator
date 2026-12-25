package unrealagent

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestAdapterIsChatOnly(t *testing.T) {
	plugin := New()
	if _, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{}); err == nil {
		t.Fatal("terminal launch unexpectedly succeeded")
	}
	manifest := plugin.Manifest()
	if manifest.ID != adapterID || manifest.Name != "Unreal Agent" || !reflect.DeepEqual(manifest.Capabilities, []adapters.Capability{adapters.CapabilityAgent}) {
		t.Fatalf("manifest = %#v", manifest)
	}
}

func TestResolveBinaryNeedsTheInstalledRunner(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unreal Agent has no Windows build")
	}
	fixedPaths := runnerSpec.UnixPaths
	runnerSpec.UnixPaths = nil
	t.Cleanup(func() { runnerSpec.UnixPaths = fixedPaths })
	dir := t.TempDir()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PATH", dir)
	plugin := New()
	if got, err := plugin.ResolveBinary(context.Background()); !errors.Is(err, ports.ErrAgentBinaryNotFound) {
		t.Fatalf("ResolveBinary() without the runner = (%q, %v), want not found", got, err)
	}
	runner := filepath.Join(dir, "unreal-agent-runner")
	if err := os.WriteFile(runner, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got, err := plugin.ResolveBinary(context.Background()); err != nil || got != runner {
		t.Fatalf("ResolveBinary() = (%q, %v), want %q", got, err, runner)
	}
	if got, err := (&Plugin{goos: "windows"}).ResolveBinary(context.Background()); !errors.Is(err, ports.ErrAgentBinaryNotFound) {
		t.Fatalf("ResolveBinary() on Windows = (%q, %v), want not found", got, err)
	}
}

func TestResolveBinaryHonorsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := New().ResolveBinary(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("ResolveBinary error = %v", err)
	}
}

func TestErrorOriginStack(t *testing.T) {
	_, err := (&Plugin{}).GetLaunchCommand(context.Background(), ports.LaunchConfig{})
	errorstest.RequireOriginStack(t, err, "adapters/agent/unrealagent")
}

package unrealagent

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestAdapterIsBuiltInAndChatOnly(t *testing.T) {
	plugin := &Plugin{executable: func() (string, error) { return "/Applications/AO.app/ao", nil }}
	if got, err := plugin.ResolveBinary(context.Background()); err != nil || got != "/Applications/AO.app/ao" {
		t.Fatalf("ResolveBinary() = (%q, %v)", got, err)
	}
	if _, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{}); err == nil {
		t.Fatal("terminal launch unexpectedly succeeded")
	}
	manifest := plugin.Manifest()
	if manifest.ID != adapterID || manifest.Name != "Unreal Agent" || !reflect.DeepEqual(manifest.Capabilities, []adapters.Capability{adapters.CapabilityAgent}) {
		t.Fatalf("manifest = %#v", manifest)
	}
}

func TestResolveBinaryFollowsPlatformSupport(t *testing.T) {
	for goos, supported := range map[string]bool{"darwin": true, "linux": true, "windows": false} {
		plugin := &Plugin{executable: func() (string, error) { return "/ao", nil }, goos: goos}
		_, err := plugin.ResolveBinary(context.Background())
		if domain.HarnessUnreal.BuiltInOn(goos) != supported || (err == nil) != supported {
			t.Fatalf("%s: built in = %v, err = %v", goos, domain.HarnessUnreal.BuiltInOn(goos), err)
		}
		if !supported && !errors.Is(err, ports.ErrAgentBinaryNotFound) {
			t.Fatalf("%s: err = %v, want binary not found", goos, err)
		}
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

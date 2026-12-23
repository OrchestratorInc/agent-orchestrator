package bridgeacp

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type fakePlugin struct {
	binary string
	err    error
	auth   ports.AgentAuthStatus
	env    map[string]string
}

func (f fakePlugin) ResolveBinary(context.Context) (string, error) { return f.binary, f.err }
func (f fakePlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return f.auth, nil
}
func (f fakePlugin) AugmentRuntimeEnv(env map[string]string, _ string) {
	for k, v := range f.env {
		env[k] = v
	}
}

func TestConfigureLaunchesTheBridgeWithTheResolvedProvider(t *testing.T) {
	recipe, _ := RecipeFor(domain.HarnessCrush)
	data := t.TempDir()
	args, env, err := configure(context.Background(), recipe, fakePlugin{binary: "/opt/crush"}, acpdriver.LaunchConfig{
		DataDir: data, Model: "sonnet", Permissions: ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"chat-bridge", "--harness", "crush", "--provider", "/opt/crush",
		"--state-dir", filepath.Join(data, "chat-bridge", "crush"),
		"--mode", "auto", "--model", "sonnet",
	}
	if !reflect.DeepEqual(args, want) || env != nil {
		t.Fatalf("args = %#v env = %#v", args, env)
	}
}

func TestConfigureRequiresTheProviderBinary(t *testing.T) {
	recipe, _ := RecipeFor(domain.HarnessAmp)
	_, _, err := configure(context.Background(), recipe, fakePlugin{err: errors.New("not installed")}, acpdriver.LaunchConfig{DataDir: t.TempDir()})
	if !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatalf("err = %v, want ErrChatDriverUnavailable", err)
	}
}

func TestBridgePluginKeepsProviderAuthAndEnvironment(t *testing.T) {
	plugin := bridgePlugin{
		provider:   fakePlugin{auth: ports.AgentAuthStatusUnauthorized, env: map[string]string{"X": "1"}},
		executable: func() (string, error) { return "/opt/ao", nil },
	}
	if bin, _ := plugin.ResolveBinary(context.Background()); bin != "/opt/ao" {
		t.Fatalf("bridge binary = %q", bin)
	}
	if status, _ := plugin.AuthStatus(context.Background()); status != ports.AgentAuthStatusUnauthorized {
		t.Fatalf("auth = %q", status)
	}
	env := map[string]string{}
	plugin.AugmentRuntimeEnv(env, "")
	if env["X"] != "1" {
		t.Fatal("provider runtime environment was not applied")
	}
}

func TestProbeRefusesAMissingProvider(t *testing.T) {
	recipe, _ := RecipeFor(domain.HarnessTau)
	driver := newDriver(recipe, fakePlugin{err: errors.New("tau not found")}, func() (string, error) { return "/opt/ao", nil }, nil)
	if _, err := driver.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatalf("probe = %v, want ErrChatDriverUnavailable", err)
	}
	if driver.Harness() != domain.HarnessTau {
		t.Fatalf("harness = %q", driver.Harness())
	}
}

func TestSessionModeIDsRoundTrip(t *testing.T) {
	if SessionModeID("") != "" {
		t.Fatal("an unset approval must leave the session mode alone")
	}
	for _, mode := range []ports.PermissionMode{
		ports.PermissionModeDefault, ports.PermissionModeAcceptEdits,
		ports.PermissionModeAuto, ports.PermissionModeBypassPermissions,
	} {
		got, ok := modeFromID(acpsdkMode(SessionModeID(mode)))
		if !ok || got != mode {
			t.Errorf("mode %q round-tripped to %q", mode, got)
		}
	}
}

func acpsdkMode(id string) acpsdk.SessionModeId { return acpsdk.SessionModeId(id) }

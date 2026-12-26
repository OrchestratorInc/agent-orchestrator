package nativeacp

import (
	"context"
	"errors"
	"reflect"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakePlugin struct {
	binary  string
	binErr  error
	status  ports.AgentAuthStatus
	authErr error
}

type fakeAugmentingPlugin struct {
	fakePlugin
	dataDir string
}

func (p *fakeAugmentingPlugin) AugmentRuntimeEnv(env map[string]string, dataDir string) {
	p.dataDir = dataDir
	env["PROVIDER_DATA_DIR"] = dataDir + "/provider"
}

func (p fakePlugin) ResolveBinary(context.Context) (string, error) { return p.binary, p.binErr }
func (p fakePlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return p.status, p.authErr
}

func TestBindingLaunchesExactUserInstalledBinary(t *testing.T) {
	const userBinary = "/Users/test/.local/bin/provider"
	var configured acpdriver.LaunchConfig
	type contextKey struct{}
	launchCtx := context.WithValue(context.Background(), contextKey{}, "launch-context")
	finalFailure := errors.New("inline provider failure")
	finalChunkFailure := &acpdriver.FinalChunkFailure{
		Match: func(string) error { return finalFailure },
	}
	cfg := buildConfig(fakePlugin{binary: userBinary, status: ports.AgentAuthStatusAuthorized}, Config{
		Harness:           domain.HarnessOpenCode,
		FixedAgentMode:    true,
		FinalChunkFailure: finalChunkFailure,
		Configure: func(ctx context.Context, in acpdriver.LaunchConfig) ([]string, map[string]string, error) {
			if ctx.Value(contextKey{}) != "launch-context" {
				t.Fatal("Configure did not receive the launch context")
			}
			configured = in
			return []string{"acp"}, map[string]string{"PROVIDER_CONFIG": "/ao/config.json"}, nil
		},
	}, nil)

	if cfg.FinalChunkFailure != finalChunkFailure || !errors.Is(cfg.FinalChunkFailure.Match("text"), finalFailure) {
		t.Fatal("native binding dropped FinalChunkFailure hook")
	}
	if !cfg.FixedAgentMode {
		t.Fatal("native binding dropped fixed-agent policy")
	}
	if err := cfg.Probe(context.Background()); err != nil {
		t.Fatalf("Probe: %v", err)
	}
	launch, err := cfg.Launch(launchCtx, acpdriver.LaunchConfig{
		SessionID: "session-1", DataDir: "/ao", WorkspacePath: "/worktree",
		Env: map[string]string{"PATH": "/user/bin", "KEEP": "yes"}, Model: "provider/model",
		Permissions: ports.PermissionModeAcceptEdits, SystemPrompt: "AO rules",
	})
	if err != nil {
		t.Fatalf("Launch: %v", err)
	}
	if launch.Command != userBinary {
		t.Fatalf("command = %q, want exact plugin-resolved binary %q", launch.Command, userBinary)
	}
	if len(launch.Args) != 1 || launch.Args[0] != "acp" {
		t.Fatalf("args = %#v", launch.Args)
	}
	if launch.Env["PATH"] != "/user/bin" || launch.Env["KEEP"] != "yes" ||
		launch.Env["PROVIDER_CONFIG"] != "/ao/config.json" {
		t.Fatalf("merged env = %#v", launch.Env)
	}
	if configured.DataDir != "/ao" || configured.WorkspacePath != "/worktree" ||
		configured.Model != "provider/model" || configured.Permissions != ports.PermissionModeAcceptEdits ||
		configured.SystemPrompt != "AO rules" || configured.SessionID != "session-1" {
		t.Fatalf("configure input = %#v", configured)
	}
	for _, capability := range []ports.ChatCapability{
		ports.ChatCapabilityStreaming,
		ports.ChatCapabilityTools,
		ports.ChatCapabilityApprovals,
		ports.ChatCapabilityInterrupt,
		ports.ChatCapabilityResume,
	} {
		if !cfg.Capabilities[capability] {
			t.Errorf("base capability %q is false", capability)
		}
	}
}

func TestBindingMapsPluginDiscoveryAndAuth(t *testing.T) {
	t.Run("incomplete provider binding", func(t *testing.T) {
		cfg := buildConfig(fakePlugin{binary: "/user/provider"}, Config{Harness: domain.HarnessDroid}, nil)
		if err := cfg.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverUnavailable) {
			t.Fatalf("Probe error = %v", err)
		}
		if _, err := cfg.Launch(context.Background(), acpdriver.LaunchConfig{}); !errors.Is(err, ports.ErrChatDriverUnavailable) {
			t.Fatalf("Launch error = %v", err)
		}
	})

	t.Run("missing user binary", func(t *testing.T) {
		cfg := buildConfig(fakePlugin{binErr: ports.ErrAgentBinaryNotFound}, Config{
			Harness: domain.HarnessDroid, Configure: func(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
				return []string{"exec"}, nil, nil
			},
		}, nil)
		if err := cfg.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverUnavailable) ||
			!errors.Is(err, ports.ErrAgentBinaryNotFound) {
			t.Fatalf("Probe error = %v", err)
		}
	})

	t.Run("installed but logged out", func(t *testing.T) {
		cfg := buildConfig(fakePlugin{binary: "/user/droid", status: ports.AgentAuthStatusUnauthorized}, Config{
			Harness: domain.HarnessDroid, Configure: func(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
				return []string{"exec"}, nil, nil
			},
		}, nil)
		if err := cfg.Probe(context.Background()); !errors.Is(err, ports.ErrChatAuthRequired) {
			t.Fatalf("Probe error = %v, want ErrChatAuthRequired", err)
		}
	})

	t.Run("inconclusive auth is not logged out", func(t *testing.T) {
		cfg := buildConfig(fakePlugin{binary: "/user/opencode", authErr: errors.New("probe timed out")}, Config{
			Harness: domain.HarnessOpenCode, Configure: func(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
				return []string{"acp"}, nil, nil
			},
		}, nil)
		if err := cfg.Probe(context.Background()); err != nil {
			t.Fatalf("Probe: %v", err)
		}
	})
}

func TestBindingForwardsBackgroundTaskControl(t *testing.T) {
	stopped := errors.New("stopped by the provider")
	cfg := buildConfig(fakePlugin{}, Config{
		Harness: domain.HarnessGrok,
		BackgroundTasks: func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
			return []ports.ChatBackgroundTask{{ID: "dev"}}, nil
		},
		StopBackgroundTask: func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId, string) error {
			return stopped
		},
	}, nil)
	if cfg.BackgroundTasks == nil || cfg.StopBackgroundTask == nil {
		t.Fatal("native binding dropped the background task hooks")
	}
	if tasks, _ := cfg.BackgroundTasks(context.Background(), nil, "s"); len(tasks) != 1 || tasks[0].ID != "dev" {
		t.Fatalf("tasks = %+v", tasks)
	}
	if err := cfg.StopBackgroundTask(context.Background(), nil, "s", "dev"); !errors.Is(err, stopped) {
		t.Fatalf("stop = %v", err)
	}
}

func TestBindingForwardsSessionMetadata(t *testing.T) {
	var received acpdriver.LaunchConfig
	cfg := buildConfig(fakePlugin{}, Config{
		Harness: domain.HarnessGrok,
		SessionMeta: func(in acpdriver.LaunchConfig) map[string]any {
			received = in
			return map[string]any{"rules": in.SystemPrompt, "autoMode": in.Permissions == ports.PermissionModeAuto}
		},
	}, nil)
	if cfg.SessionMeta == nil {
		t.Fatal("native binding dropped the session metadata hook")
	}
	launch := acpdriver.LaunchConfig{SessionID: "grok-1", SystemPrompt: "AO system rules", Permissions: ports.PermissionModeAuto}
	want := map[string]any{"rules": "AO system rules", "autoMode": true}
	if got := cfg.SessionMeta(launch); !reflect.DeepEqual(got, want) || !reflect.DeepEqual(received, launch) {
		t.Fatalf("metadata = %#v, input = %#v; want %#v, %#v", got, received, want, launch)
	}
	if cfg.SessionPreamble != nil {
		t.Fatal("session metadata must not inject a first-message preamble")
	}
}

func TestBindingReusesPluginRuntimeEnvironment(t *testing.T) {
	plugin := &fakeAugmentingPlugin{fakePlugin: fakePlugin{
		binary: "/user/provider", status: ports.AgentAuthStatusAuthorized,
	}}
	cfg := buildConfig(plugin, Config{
		Harness: domain.HarnessCursor,
		Configure: func(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
			return []string{"acp"}, nil, nil
		},
	}, nil)

	launch, err := cfg.Launch(context.Background(), acpdriver.LaunchConfig{
		DataDir: "/ao", Env: map[string]string{"KEEP": "yes"},
	})
	if err != nil {
		t.Fatalf("Launch: %v", err)
	}
	if plugin.dataDir != "/ao" || launch.Env["PROVIDER_DATA_DIR"] != "/ao/provider" ||
		launch.Env["KEEP"] != "yes" {
		t.Fatalf("plugin data dir/env = %q, %#v", plugin.dataDir, launch.Env)
	}
}

func TestBindingRetainsNativeInitializeAdmission(t *testing.T) {
	sentinel := errors.New("unqualified native version")
	cfg := buildConfig(fakePlugin{}, Config{ValidateInitialize: func(acpsdk.InitializeResponse) error { return sentinel }}, nil)
	if cfg.ValidateInitialize == nil || !errors.Is(cfg.ValidateInitialize(acpsdk.InitializeResponse{}), sentinel) {
		t.Fatal("native identity admission lost")
	}
}

func TestBindingPreflightRejectsUnavailableProviderBeforeDiscovery(t *testing.T) {
	sentinel := errors.New("provider requires Unix")
	cfg := buildConfig(fakePlugin{binErr: ports.ErrAgentBinaryNotFound}, Config{
		Harness:   domain.HarnessClaudeCode,
		Preflight: func(context.Context) error { return sentinel },
		Configure: func(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
			return nil, nil, nil
		},
	}, nil)
	if err := cfg.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverUnavailable) || !errors.Is(err, sentinel) {
		t.Fatalf("Probe error = %v, want prerequisite failure before binary discovery", err)
	}
}

func TestBindingPreservesContextualEnvironmentValidation(t *testing.T) {
	sentinel := errors.New("native config missing")
	driver := New(fakePlugin{}, Config{
		ValidateEnvironment: func(_ context.Context, env map[string]string) error {
			if env["CONFIG"] != "/project/config.yaml" {
				return sentinel
			}
			return nil
		},
	}, nil)
	validator, ok := driver.(ports.ChatEnvironmentValidator)
	if !ok {
		t.Fatal("native ACP binding lost contextual validation")
	}
	if err := validator.ValidateEnvironment(context.Background(), nil); !errors.Is(err, sentinel) {
		t.Fatalf("missing config error = %v", err)
	}
	if err := validator.ValidateEnvironment(context.Background(), map[string]string{"CONFIG": "/project/config.yaml"}); err != nil {
		t.Fatalf("project config rejected: %v", err)
	}
}

func TestFailureOriginStack(t *testing.T) {
	err := buildConfig(fakePlugin{}, Config{}, nil).Probe(t.Context())
	if !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatalf("error = %v, want wrapped cause", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/nativeacp")
}

// Background calls (task naming) ask for a text-only turn. A binding that can't
// remove its provider's native tools must refuse them before the provider runs,
// and still launch ordinary turns unchanged.
func TestRefuseDisabledToolsRefusesTextOnlyLaunches(t *testing.T) {
	calls := 0
	configure := RefuseDisabledTools("Lab ACP", func(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
		calls++
		return []string{"acp"}, map[string]string{"K": "v"}, nil
	})

	_, _, err := configure(context.Background(), acpdriver.LaunchConfig{DisableTools: true})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("err = %v, want ErrChatCapabilityUnavailable", err)
	}
	if calls != 0 {
		t.Fatalf("configure ran %d times for a refused launch", calls)
	}

	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil || !reflect.DeepEqual(args, []string{"acp"}) || env["K"] != "v" || calls != 1 {
		t.Fatalf("ordinary launch: args=%v env=%v err=%v calls=%d", args, env, err, calls)
	}
}

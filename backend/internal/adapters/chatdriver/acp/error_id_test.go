package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

func errorIDDriver(t *testing.T, agent *fakeAgent, cfg Config) *Driver {
	t.Helper()
	cfg.Harness = domain.HarnessClaudeCode
	cfg.Capabilities = ports.ChatCapabilities{ports.ChatCapabilityStreaming: true}
	cfg.Probe = func(context.Context) error { return nil }
	if cfg.Launch == nil {
		cfg.Launch = func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil }
	}
	driver := New(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	return driver
}

func requireStartID(t *testing.T, name string, err error, want errid.ID) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: Start succeeded, want %s", name, want)
	}
	if got, ok := errid.Of(err); !ok || got != want {
		t.Fatalf("%s: error %q has ID %q, want %s", name, err, got, want)
	}
}

// requireStartPlace accepts any ID of the place: the cause there depends on
// the agent's own answer.
func requireStartPlace(t *testing.T, name string, err error, place errid.Causes) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: Start succeeded, want a failure at the place", name)
	}
	got, _ := errid.Of(err)
	for _, id := range place {
		if got == id {
			return
		}
	}
	t.Fatalf("%s: error %q has ID %q, want one of the place's %v", name, err, got, place)
}

// reconnectedProcess is a persistent host that answers with stored state.
func reconnectedProcess(state *persistenthost.ACPState, terminate func() error) *process {
	stdinR, stdinW := io.Pipe()
	go func() { _, _ = io.Copy(io.Discard, stdinR) }()
	return &process{
		stdin: stdinW, stdout: strings.NewReader(""), stop: func() error { return stdinW.Close() },
		reconnected: true, acpState: state, terminate: terminate,
	}
}

// Every place on the ACP start path attaches its own ID. The HTTP hop is
// proven for every ID in service/session.
func TestStartPlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()
	start := func(d *Driver, cfg ports.ChatStartConfig) error {
		if cfg.WorkspacePath == "" {
			cfg.WorkspacePath = t.TempDir()
		}
		conv, err := d.Start(ctx, cfg)
		if conv != nil {
			_ = conv.Close()
		}
		return err
	}

	t.Run("WorkspacePathCheck", func(t *testing.T) {
		err := start(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatStartConfig{WorkspacePath: "relative/path"})
		requireStartID(t, "relative path", err, errid.ChatdriverAcpWorkspacePathCheckInvalidRequest)
	})

	t.Run("SettingsValidate", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{ValidateTurnSettings: func(ports.PermissionMode, ports.ChatTurnSettings) error {
			return fmt.Errorf("%w: plan", ports.ErrChatPermissionModeUnsupported)
		}})
		requireStartID(t, "unsupported mode", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpSettingsValidatePermissionModeUnsupported)
	})

	t.Run("ReadOnlyCheck", func(t *testing.T) {
		err := start(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatStartConfig{ReadOnly: true})
		requireStartID(t, "read-only", err, errid.ChatdriverAcpReadOnlyCheckCapabilityUnavailable)
	})

	t.Run("ProcessOpen", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{}, fmt.Errorf("resolve claude-agent-acp: %w", ports.ErrAgentBinaryNotFound)
		}})
		requireStartID(t, "binary missing", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpProcessOpenBinaryMissing)
	})

	t.Run("StaleHostStop", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{})
		d.openProcess = func(context.Context, LaunchConfig, func(context.Context) (map[string]string, error)) (*process, error) {
			return reconnectedProcess(nil, func() error { return errors.New("host did not stop") }), nil
		}
		requireStartID(t, "stop failed", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpStaleHostStopStaleHostStopFailed)
	})

	t.Run("Initialize", func(t *testing.T) {
		agent := &fakeAgent{initErr: &acpsdk.RequestError{Code: -32000, Message: "authentication required"}}
		requireStartID(t, "signed out", start(errorIDDriver(t, agent, Config{}), ports.ChatStartConfig{}), errid.ChatdriverAcpInitializeNotSignedIn)

		d := errorIDDriver(t, &fakeAgent{}, Config{})
		d.useTestProcess(exitingSpawn)
		requireStartID(t, "agent exited", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpInitializeAgentExited)
	})

	t.Run("FreshStartCheck", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{})
		state := &persistenthost.ACPState{
			SessionID: "live", InitializeResult: json.RawMessage(`{"protocolVersion":1}`), SessionResult: json.RawMessage(`{}`),
		}
		d.openProcess = func(context.Context, LaunchConfig, func(context.Context) (map[string]string, error)) (*process, error) {
			return reconnectedProcess(state, func() error { return nil }), nil
		}
		requireStartID(t, "live host", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpFreshStartCheckRecoveryInconclusive)
	})

	t.Run("DirectoriesResolve", func(t *testing.T) {
		agent := &fakeAgent{capabilities: &acpsdk.AgentCapabilities{SessionCapabilities: acpsdk.SessionCapabilities{
			AdditionalDirectories: &acpsdk.SessionAdditionalDirectoriesCapabilities{},
		}}}
		err := start(errorIDDriver(t, agent, Config{}), ports.ChatStartConfig{AdditionalDirectories: []string{"relative"}})
		requireStartID(t, "relative directory", err, errid.ChatdriverAcpDirectoriesResolveDirectoryInvalid)
	})

	t.Run("MCPServersNormalize", func(t *testing.T) {
		err := start(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatStartConfig{MCPServers: []ports.ChatMCPServerConfig{{Name: ""}}})
		requireStartID(t, "unnamed server", err, errid.ChatdriverAcpMCPServersNormalizeMCPServerInvalid)
	})

	t.Run("SessionNew", func(t *testing.T) {
		agent := &fakeAgent{newErr: &acpsdk.RequestError{Code: -32602, Message: "cwd is not allowed"}}
		requireStartID(t, "agent refused", start(errorIDDriver(t, agent, Config{}), ports.ChatStartConfig{}), errid.ChatdriverAcpSessionNewAgentInvalidParams)
	})

	t.Run("LaunchOptionsApply", func(t *testing.T) {
		agent := &fakeAgent{configErr: &acpsdk.RequestError{Code: -32602, Message: "bad option"}}
		d := errorIDDriver(t, agent, Config{LaunchSessionOptions: func(LaunchConfig) []SessionOption {
			return []SessionOption{{ID: "thought_level", Value: "high"}}
		}})
		requireStartPlace(t, "option refused", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpLaunchOptionsApplyCauses)
	})

	t.Run("InitialSettingsApply", func(t *testing.T) {
		agent := &fakeAgent{
			configErr: &acpsdk.RequestError{Code: -32602, Message: "bad model"},
			newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a", "a", "b")},
		}
		d := errorIDDriver(t, agent, Config{SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model}}
		}})
		err := start(d, ports.ChatStartConfig{Model: "b"})
		requireStartPlace(t, "model refused", err, errid.ChatdriverAcpInitialSettingsApplyCauses)
	})
}

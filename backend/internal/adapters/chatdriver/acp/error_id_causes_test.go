package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os/exec"
	"runtime"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// hostDriver is a driver on the production path: a real detached chat host
// (this test binary, see TestMain) runs the agent Launch names.
func hostDriver(launch func(context.Context, LaunchConfig) (Launch, error)) *Driver {
	return New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       launch,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func hostStart(t *testing.T, d *Driver) error {
	t.Helper()
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{
		SessionID: "s1", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	})
	if conv != nil {
		_ = conv.Close()
	}
	return err
}

// Building the launch fails before any host starts: the binding's own error,
// or no command at all.
func TestLaunchPrepareNamesTheBindingsFailure(t *testing.T) {
	_, lookErr := exec.LookPath("ao-no-such-agent-binary")
	if lookErr == nil {
		t.Skip("the missing binary exists")
	}
	err := hostStart(t, hostDriver(func(context.Context, LaunchConfig) (Launch, error) {
		return Launch{}, fmt.Errorf("resolve agent: %w", lookErr)
	}))
	requireStartID(t, "binary missing", err, errid.ChatdriverAcpLaunchPrepareBinaryMissing)

	err = hostStart(t, hostDriver(func(context.Context, LaunchConfig) (Launch, error) { return Launch{}, nil }))
	if !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatalf("err = %v, want the driver-unavailable sentinel kept", err)
	}
	requireStartID(t, "empty command", err, errid.ChatdriverAcpLaunchPrepareLaunchCommandEmpty)
}

// An agent that ends while AO opens its conversation is named by how it ended,
// as the real chat host recorded it.
func TestAgentExitDuringHandshakeCarriesTheHostsID(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the agent is a POSIX shell script")
	}
	for name, tc := range map[string]struct {
		script string
		want   errid.ID
	}{
		"failure status": {"read line; exit 3", errid.ChatdriverPersistenthostProviderHandshakeExitExitedNonZero},
		"killed":         {"read line; kill -KILL $$", errid.ChatdriverPersistenthostProviderHandshakeExitKilled},
		"success status": {"read line; exit 0", errid.ChatdriverPersistenthostProviderHandshakeExitAgentExited},
	} {
		t.Run(name, func(t *testing.T) {
			err := hostStart(t, hostDriver(func(context.Context, LaunchConfig) (Launch, error) {
				return Launch{Command: "sh", Args: []string{"-c", tc.script}}, nil
			}))
			requireStartID(t, name, err, tc.want)
		})
	}
}

// The agent's own JSON-RPC answer names the cause, whatever step it refused.
func TestAgentAnswersAreNamedByTheirCode(t *testing.T) {
	ctx := context.Background()
	start := func(d *Driver) error {
		conv, err := d.Start(ctx, ports.ChatStartConfig{WorkspacePath: t.TempDir()})
		if conv != nil {
			_ = conv.Close()
		}
		return err
	}
	for name, tc := range map[string]struct {
		agent *fakeAgent
		want  errid.ID
	}{
		"initialize method not found": {&fakeAgent{initErr: acpsdk.NewMethodNotFound("initialize")}, errid.ChatdriverAcpInitializeAgentMethodNotFound},
		"initialize internal error":   {&fakeAgent{initErr: acpsdk.NewInternalError(map[string]any{"details": "boom"})}, errid.ChatdriverAcpInitializeAgentInternalError},
		"session/new resource":        {&fakeAgent{newErr: &acpsdk.RequestError{Code: acpResourceNotFound, Message: "no such cwd"}}, errid.ChatdriverAcpSessionNewAgentResourceNotFound},
		"session/new other code":      {&fakeAgent{newErr: &acpsdk.RequestError{Code: -32099, Message: "agent specific"}}, errid.ChatdriverAcpSessionNewAgentErrorOtherCode},
	} {
		t.Run(name, func(t *testing.T) {
			requireStartID(t, name, start(errorIDDriver(t, tc.agent, Config{})), tc.want)
		})
	}

	t.Run("binding refused the handshake", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{ValidateInitialize: func(acpsdk.InitializeResponse) error {
			return errors.New("agent too old")
		}})
		err := start(d)
		if !errors.Is(err, ports.ErrChatDriverIncompatible) {
			t.Fatalf("err = %v, want the incompatible sentinel kept", err)
		}
		requireStartID(t, "handshake refused", err, errid.ChatdriverAcpInitializeAgentHandshakeRejected)
	})

	t.Run("surviving host record incomplete", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{})
		state := &persistenthost.ACPState{SessionID: "live"}
		d.openProcess = func(context.Context, LaunchConfig, func(context.Context) (map[string]string, error)) (*process, error) {
			return reconnectedProcess(state, func() error { return nil }), nil
		}
		requireStartID(t, "incomplete", start(d), errid.ChatdriverAcpInitializeHostStateIncomplete)
	})

	t.Run("surviving host record unreadable", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{})
		state := &persistenthost.ACPState{SessionID: "live", InitializeResult: json.RawMessage(`{not json`), SessionResult: json.RawMessage(`{}`)}
		d.openProcess = func(context.Context, LaunchConfig, func(context.Context) (map[string]string, error)) (*process, error) {
			return reconnectedProcess(state, func() error { return nil }), nil
		}
		requireStartID(t, "unreadable", start(d), errid.ChatdriverAcpInitializeHostStateUnreadable)
	})
}

// What the session asks for and the agent cannot take is named for the thing
// refused.
func TestStartRefusalsNameWhatWasRefused(t *testing.T) {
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

	t.Run("directory outside the workspace", func(t *testing.T) {
		err := start(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatStartConfig{AdditionalDirectories: []string{t.TempDir()}})
		requireStartID(t, "outside cwd", err, errid.ChatdriverAcpDirectoriesResolveCapabilityUnavailable)
	})

	t.Run("directory missing", func(t *testing.T) {
		workspace := t.TempDir()
		err := start(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatStartConfig{
			WorkspacePath: workspace, AdditionalDirectories: []string{workspace + "/gone"},
		})
		requireStartID(t, "missing folder", err, errid.ChatdriverAcpDirectoriesResolveNotFound)
	})

	t.Run("HTTP MCP server unsupported", func(t *testing.T) {
		err := start(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatStartConfig{MCPServers: []ports.ChatMCPServerConfig{
			{Name: "web", Type: "http", URL: "http://127.0.0.1:1"},
		}})
		requireStartID(t, "http", err, errid.ChatdriverAcpMCPServersNormalizeCapabilityUnavailable)
	})

	t.Run("binding rejects the model", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{ValidateTurnSettings: func(ports.PermissionMode, ports.ChatTurnSettings) error {
			return fmt.Errorf("%w: model must use provider/model format", ports.ErrChatConfigOptionInvalid)
		}})
		requireStartID(t, "model format", start(d, ports.ChatStartConfig{Model: "sonnet"}), errid.ChatdriverAcpSettingsValidateModelRejected)
	})

	t.Run("launch option not advertised", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{RequireAdvertisedOptions: true, LaunchSessionOptions: func(LaunchConfig) []SessionOption {
			return []SessionOption{{ID: "thought_level", Value: "high"}}
		}})
		requireStartID(t, "not advertised", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpLaunchOptionsApplyOptionNotAdvertised)
	})

	t.Run("launch option setter missing", func(t *testing.T) {
		agent := &fakeAgent{configErr: acpsdk.NewMethodNotFound("session/set_config_option")}
		d := errorIDDriver(t, agent, Config{LaunchSessionOptions: func(LaunchConfig) []SessionOption {
			return []SessionOption{{ID: "thought_level", Value: "high"}}
		}})
		requireStartID(t, "setter missing", start(d, ports.ChatStartConfig{}), errid.ChatdriverAcpLaunchOptionsApplySetterUnsupported)
	})

	t.Run("model not offered", func(t *testing.T) {
		agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a", "a", "b")}}
		d := errorIDDriver(t, agent, Config{RequireAdvertisedOptions: true, SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model}}
		}})
		requireStartID(t, "model c", start(d, ports.ChatStartConfig{Model: "c"}), errid.ChatdriverAcpInitialSettingsApplyModelRejected)
	})
}

// Every resume step has its own place.
func TestResumePlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()
	resume := func(d *Driver, cfg ports.ChatResumeConfig) error {
		if cfg.WorkspacePath == "" {
			cfg.WorkspacePath = t.TempDir()
		}
		conv, err := d.Resume(ctx, cfg)
		if conv != nil {
			_ = conv.Close()
		}
		return err
	}
	loadable := &acpsdk.AgentCapabilities{LoadSession: true}

	t.Run("no stored conversation", func(t *testing.T) {
		err := resume(errorIDDriver(t, &fakeAgent{}, Config{}), ports.ChatResumeConfig{})
		if !errors.Is(err, ports.ErrChatResumeFailed) {
			t.Fatalf("err = %v, want the resume sentinel kept", err)
		}
		requireStartID(t, "no id", err, errid.ChatdriverAcpResumeRequestCheckConversationIDMissing)
	})

	t.Run("agent cannot restore", func(t *testing.T) {
		agent := &fakeAgent{capabilities: &acpsdk.AgentCapabilities{}}
		err := resume(errorIDDriver(t, agent, Config{}), ports.ChatResumeConfig{ProviderConversationID: "c1"})
		requireStartID(t, "no load or resume", err, errid.ChatdriverAcpRestoreSupportCheckRestoreUnsupported)
	})

	t.Run("agent has no such conversation", func(t *testing.T) {
		agent := &fakeAgent{capabilities: loadable, failLoadFrom: 1,
			failLoadErr: &acpsdk.RequestError{Code: acpResourceNotFound, Message: "Resource not found"}}
		err := resume(errorIDDriver(t, agent, Config{}), ports.ChatResumeConfig{ProviderConversationID: "c1"})
		requireStartID(t, "missing conversation", err, errid.ChatdriverAcpSessionLoadAgentResourceNotFound)
	})

	t.Run("agent cannot replay history", func(t *testing.T) {
		agent := &fakeAgent{capabilities: loadable, failLoadFrom: 1, failLoadErr: errors.New("transcript replay failed")}
		err := resume(errorIDDriver(t, agent, Config{}), ports.ChatResumeConfig{ProviderConversationID: "c1"})
		requireStartID(t, "replay failed", err, errid.ChatdriverAcpSessionLoadHistoryLoadFailed)
	})

	t.Run("surviving host holds another conversation", func(t *testing.T) {
		d := errorIDDriver(t, &fakeAgent{}, Config{})
		state := &persistenthost.ACPState{
			SessionID: "other", InitializeResult: json.RawMessage(`{"protocolVersion":1}`), SessionResult: json.RawMessage(`{}`),
		}
		d.openProcess = func(context.Context, LaunchConfig, func(context.Context) (map[string]string, error)) (*process, error) {
			return reconnectedProcess(state, func() error { return nil }), nil
		}
		err := resume(d, ports.ChatResumeConfig{ProviderConversationID: "c1"})
		requireStartID(t, "mismatch", err, errid.ChatdriverAcpLiveSessionAdoptLiveSessionMismatch)
	})
}

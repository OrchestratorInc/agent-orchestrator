package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"log/slog"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
)

// HostOptions configures host callbacks and session policies.
type HostOptions struct {
	SelectOption         func(SessionOption, []chatdriver.ConfigOption) (SessionOption, error)
	CompletedStopReasons []acpsdk.StopReason
	AwaitTurn            func(context.Context) bool
	ModelAlias           func(string, []chatdriver.ConfigOptionChoice) (string, bool)
	Refused              func(string)
	SessionOpened        func(chatdriver.Conversation)
	SessionMode          func(chatdriver.PermissionMode) string
	SelectMode           func(string, []chatdriver.ConfigOption) (string, error)
	PermissionPolicy     PermissionPolicy
	Launch               func(context.Context, LaunchConfig) (Launch, error)
	StartProcess         func(context.Context, Launch, string) (chatdriver.Transport, error)
	FilterFrame          func(json.RawMessage) json.RawMessage
	MaxFrameBytes        int
	HandshakeTimeout     time.Duration
	ResumeTimeout        time.Duration
	ReadOnly             *ReadOnlySession
	Decide               func(context.Context, ClientApprovalRequest) (string, error)
	Ask                  func(context.Context, chatdriver.InputRequest) (chatdriver.InputResponse, error)
	Policy               *RequestPolicy
	BeforeSession        func(context.Context) error
	SessionMeta          func(LaunchConfig, map[string]any) map[string]any
	WorkChanged          func(WorkState)
	SteerInterrupt       func(SteeringState) bool
	PermissionOptions    func(acpsdk.RequestPermissionRequest) []acpsdk.PermissionOption
	// PermissionCancelled supplies a reason and error for unavailable, options, policy, or decision cancellation.
	PermissionCancelled func(context.Context, string, error) (string, error)
}

// RequestPolicy classifies native tool requests.
type RequestPolicy struct {
	AppliesTo func(acpsdk.ToolCallUpdate) bool
	Command   func(command, dir string) string
	Edit      func(path string) string
	Read      func(path string) string
	Tool      func(acpsdk.ToolCallUpdate) string
}

func (c *conversation) clearNativeTools() {
	if c.proc != nil {
		if stream, ok := c.proc.stdin.(*hostStream); ok {
			stream.clearTools()
		}
	}
}

// NewHosted creates an ACP driver with host callbacks.
func NewHosted(cfg Config, host HostOptions, log *slog.Logger) *Driver {
	d := New(cfg, log)
	d.host = &host
	if host.SessionMode != nil {
		d.cfg.SessionMode = host.SessionMode
		d.cfg.SessionModeForAgent = nil
	}
	if host.PermissionPolicy != nil {
		d.cfg.PermissionPolicy = host.PermissionPolicy
	}
	if host.ReadOnly != nil {
		d.cfg.ReadOnly = func(LaunchConfig) ReadOnlySession { return *host.ReadOnly }
	}
	if host.HandshakeTimeout > 0 {
		d.handshakeTimeout = host.HandshakeTimeout
	}
	if host.BeforeSession != nil {
		after := d.cfg.AfterInitialize
		d.cfg.AfterInitialize = func(ctx context.Context, connection *acpsdk.ClientSideConnection, init acpsdk.InitializeResponse, cfg LaunchConfig) error {
			if after != nil {
				if err := after(ctx, connection, init, cfg); err != nil {
					return err
				}
			}
			return host.BeforeSession(ctx)
		}
	}
	if host.SessionMeta != nil {
		meta := d.cfg.SessionMeta
		d.cfg.SessionMeta = func(cfg LaunchConfig) map[string]any {
			value := map[string]any{}
			if meta != nil {
				value = meta(cfg)
			}
			return host.SessionMeta(cfg, value)
		}
	}
	d.openProcess = d.openHostedProcess
	d.spawn = func(launch Launch, workdir string) (*process, error) {
		return d.spawnHosted(context.Background(), launch, workdir)
	}
	return d
}

func (d *Driver) openHostedProcess(ctx context.Context, cfg LaunchConfig, prepareEnv func(context.Context) (map[string]string, error)) (*process, error) {
	if cfg.ReconnectOnly {
		return nil, errors.New("hosted ACP conversation is not attached")
	}
	if prepareEnv != nil {
		env, err := prepareEnv(ctx)
		if err != nil {
			return nil, err
		}
		cfg.Env = env
	}
	launch, err := d.launch(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return d.spawnHosted(ctx, launch, cfg.WorkspacePath)
}

func (d *Driver) spawnHosted(ctx context.Context, launch Launch, workdir string) (*process, error) {
	var proc *process
	if d.host.StartProcess == nil {
		var err error
		proc, err = spawnAgent(launch, workdir)
		if err != nil {
			return nil, err
		}
	} else {
		transport, err := d.host.StartProcess(ctx, launch, workdir)
		if err != nil {
			return nil, err
		}
		proc = &process{stdin: transport.Input, stdout: transport.Output, stop: transport.Stop, terminate: transport.Terminate}
	}
	proc.host = d.host
	proc.initialLaunch = &launch
	proc.sandbox = sandboxValue(launch.Env)
	if d.host.FilterFrame != nil || d.host.MaxFrameBytes > 0 {
		stream := &hostStream{input: proc.stdin, output: bufio.NewReader(proc.stdout), filter: d.host.FilterFrame, limit: d.host.MaxFrameBytes}
		proc.stdin, proc.stdout = stream, stream
	}
	return proc, nil
}

func (c *conversation) resolveModelChoice(choices []chatdriver.ConfigOptionChoice, requested string) (string, bool) {
	if resolved, ok := resolveModelChoice(c.harness, choices, requested); ok {
		return resolved, true
	}
	if c.host != nil && c.host.ModelAlias != nil {
		return c.host.ModelAlias(requested, choices)
	}
	return "", false
}

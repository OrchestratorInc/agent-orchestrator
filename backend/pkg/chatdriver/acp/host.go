package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
)

type HostOptions struct {
	Launch           func(context.Context, LaunchConfig) (Launch, error)
	StartProcess     func(context.Context, Launch, string) (chatdriver.Transport, error)
	FilterFrame      func(json.RawMessage) json.RawMessage
	MaxFrameBytes    int
	HandshakeTimeout time.Duration
	ResumeTimeout    time.Duration
	ReadOnly         *ReadOnlySession
	Decide           func(context.Context, ClientApprovalRequest) (string, error)
	Ask              func(context.Context, chatdriver.InputRequest) (chatdriver.InputResponse, error)
}

func (c *conversation) clearNativeTools() {
	if c.proc != nil {
		if stream, ok := c.proc.stdin.(*hostStream); ok {
			stream.clearTools()
		}
	}
}

func NewHosted(cfg Config, host HostOptions, log *slog.Logger) *Driver {
	d := New(cfg, log)
	d.host = &host
	if host.ReadOnly != nil {
		d.cfg.ReadOnly = func(LaunchConfig) ReadOnlySession { return *host.ReadOnly }
	}
	if host.HandshakeTimeout > 0 {
		d.handshakeTimeout = host.HandshakeTimeout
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
	if d.host.FilterFrame != nil || d.host.MaxFrameBytes > 0 {
		stream := &hostStream{input: proc.stdin, output: bufio.NewReader(proc.stdout), filter: d.host.FilterFrame, limit: d.host.MaxFrameBytes}
		proc.stdin, proc.stdout = stream, stream
	}
	return proc, nil
}

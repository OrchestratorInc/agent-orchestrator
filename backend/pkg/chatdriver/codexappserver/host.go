package codexappserver

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
)

type Transport = chatdriver.Transport

type ApprovalRequest struct {
	ID        string
	Method    string
	Params    json.RawMessage
	Summary   string
	Detail    json.RawMessage
	Decisions []chatdriver.DecisionOption
}

type RequestPolicy interface {
	Command(string, string) string
	Edit(string) string
}

type HostOptions struct {
	ChildRequestsBypassPolicy bool
	RestrictConnectors        bool
	TurnWritableRoots         bool
	RecoverMissedCompletions  bool
	ExcludeResumeHistory      bool
	Binary                    string
	StartProcess              func(context.Context, string, string, []string) (chatdriver.Transport, error)
	FilterFrame               func(json.RawMessage) json.RawMessage
	MaxFrameBytes             int
	PrepareConnection         func(context.Context, *Connection) error
	ResolveModel              func(context.Context, *Connection, string) (string, error)
	Decide                    func(context.Context, ApprovalRequest) (string, error)
	Ask                       func(context.Context, chatdriver.InputRequest) (chatdriver.InputResponse, error)
	Policy                    RequestPolicy
	Refused                   func(context.Context, string, string) string
	ResumeTimeout             time.Duration
	ReliableEvents            bool
}

type hostBinary string

func (b hostBinary) ResolveBinary(context.Context) (string, error) {
	if b == "" {
		return "", errors.New("Codex binary is required")
	}
	return string(b), nil
}

func NewHosted(options HostOptions, log *slog.Logger) *Driver {
	d := New(hostBinary(options.Binary), log)
	d.persistent = false
	d.host = &options
	if options.StartProcess != nil {
		d.spawn = func(ctx context.Context, binary, workspace string, env []string) (*process, error) {
			transport, err := options.StartProcess(ctx, binary, workspace, env)
			if err != nil {
				return nil, err
			}
			return &process{stdin: transport.Input, stdout: transport.Output, stop: transport.Stop, terminate: transport.Terminate}, nil
		}
	}
	return d
}

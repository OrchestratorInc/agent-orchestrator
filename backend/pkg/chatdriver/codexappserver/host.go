package codexappserver

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver"
)

// Transport supplies the app-server process streams and lifecycle.
type Transport = chatdriver.Transport

// ApprovalRequest describes a native approval and its offered decisions.
type ApprovalRequest struct {
	ID        string
	Method    string
	Params    json.RawMessage
	Summary   string
	Detail    json.RawMessage
	Decisions []chatdriver.DecisionOption
}

type requestPolicy interface {
	Command(string, string) string
	Edit(string) string
}

// HostOptions configures host callbacks and app-server policies.
type HostOptions struct {
	ChildRequestsBypassPolicy bool
	RestrictConnectors        bool
	TurnWritableRoots         bool
	// RecoverMissedCompletions requires each SendTurn context to remain live until that turn ends.
	RecoverMissedCompletions bool
	ExcludeResumeHistory     bool
	Binary                   string
	StartProcess             func(context.Context, string, string, []string) (chatdriver.Transport, error)
	FilterFrame              func(json.RawMessage) json.RawMessage
	MaxFrameBytes            int
	PrepareConnection        func(context.Context, *Connection) error
	ResolveModel             func(context.Context, *Connection, string) (string, error)
	Decide                   func(context.Context, ApprovalRequest) (string, error)
	Ask                      func(context.Context, chatdriver.InputRequest) (chatdriver.InputResponse, error)
	Policy                   requestPolicy
	Refused                  func(context.Context, string, string) string
	ResumeTimeout            time.Duration
	ReliableEvents           bool
}

type hostBinary string

func (b hostBinary) ResolveBinary(context.Context) (string, error) {
	if b == "" {
		return "", errors.New("Codex binary is required")
	}
	return string(b), nil
}

// NewHosted creates a Codex driver with host callbacks.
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

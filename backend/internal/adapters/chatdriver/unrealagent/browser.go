//go:build darwin || linux

package unrealagent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/json/jsontext"
	"os"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/unreallabsai/unreal-agent/harness/llm"
	"github.com/unreallabsai/unreal-agent/harness/operation"
	"github.com/unreallabsai/unreal-agent/harness/tool"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

// Unreal has no MCP transport. Its local manager accepts asynchronous tool
// operations via RemoteJobHandler. Run only browser_run in the provider
// process, with the same session identity and daemon checks as stdio MCP.
type browserRegistry struct {
	tool.Registry
	ctx        context.Context
	definition *mcp.Tool
	updates    chan operation.Operation
	calls      sync.Map // operation.ID -> *browserCall
}

type browserCall struct {
	ctx    context.Context
	cancel context.CancelFunc
	args   json.RawMessage
}

func withBrowser(ctx context.Context, registry tool.Registry, sessionID string) *browserRegistry {
	r := &browserRegistry{Registry: registry, ctx: ctx, updates: make(chan operation.Operation)}
	if os.Getenv(config.EnvBrowserRunCommand) != "" && os.Getenv("AO_SESSION_ID") == sessionID {
		r.definition = mcpserver.BrowserRunDefinition()
	}
	return r
}

func (r *browserRegistry) StaticDefinitions() []tool.Definition {
	defs := r.Registry.StaticDefinitions()
	if d := r.definition; d != nil {
		defs = append(defs, tool.Definition{Tool: llm.Tool{
			Type: llm.ToolFunction, Name: d.Name, Description: d.Description,
			Parameters: d.InputSchema.(map[string]any),
		}})
	}
	return defs
}

func (r *browserRegistry) Resolve(name string) (tool.Translator, bool) {
	if r.definition != nil && name == r.definition.Name {
		return r, true
	}
	return r.Registry.Resolve(name)
}

func (r *browserRegistry) RemoteJobPlanType() operation.RemoteJobPlanType       { return "browser_run" }
func (r *browserRegistry) RemoteJobPlanVersion() operation.RemoteJobPlanVersion { return 1 }
func (r *browserRegistry) RemoteJobUpdates() <-chan operation.Operation         { return r.updates }

func (r *browserRegistry) Translate(ctx tool.Context, call llm.ToolCall) tool.CallStatus {
	// Keep execution rights in memory. Recovering an unfinished operation must
	// never run an earlier click again or persist a browser credential.
	spec, err := operation.NewRemoteJobSpec(operation.RemoteJobPlan{
		Type: r.RemoteJobPlanType(), Version: r.RemoteJobPlanVersion(), Data: jsontext.Value("{}"),
	})
	if err != nil {
		return tool.CallStatus{Error: err.Error()}
	}
	spec.MaxOutputLength = operation.MaxOutputLength
	id := ctx.Submit(spec)
	runCtx, cancel := context.WithCancel(r.ctx)
	r.calls.Store(id, &browserCall{ctx: runCtx, cancel: cancel, args: json.RawMessage(call.Arguments)})
	return tool.CallStatus{WaitingFor: []operation.ID{id}}
}

func (r *browserRegistry) CancelRemoteJob(id operation.ID, _ string) error {
	if current, ok := r.calls.Load(id); ok {
		current.(*browserCall).cancel()
	}
	return nil
}

func (r *browserRegistry) AddRemoteJob(op operation.Operation) error {
	state, err := operation.DecodeRemoteJobState(op)
	if err != nil {
		return err
	}
	go func() {
		defer r.calls.Delete(op.ID)
		status := r.run(op.ID, &state)
		step, err := operation.UpdateRemoteJob(op, state, status)
		if err != nil {
			step, _ = operation.FailRemoteJob(op, err)
		}
		select {
		case r.updates <- *step.Operation:
		case <-r.ctx.Done():
		}
	}()
	return nil
}

func (r *browserRegistry) run(id operation.ID, state *operation.RemoteJobState) operation.Status {
	current, ok := r.calls.Load(id)
	if !ok {
		state.TerminalError = "browser_run was interrupted. Check the page before retrying."
		return operation.StatusFailed
	}
	call := current.(*browserCall)
	defer call.cancel()
	output, err := mcpserver.RunBrowserScript(call.ctx, call.args)
	if call.ctx.Err() != nil {
		return operation.StatusCanceled
	}
	if err != nil {
		state.TerminalError = err.Error()
		return operation.StatusFailed
	}
	var parts []llm.ToolResultOutput
	for _, part := range output.Content {
		switch v := part.(type) {
		case *mcp.TextContent:
			parts = append(parts, llm.ToolResultOutput{Kind: llm.ToolResultText, Value: v.Text})
		case *mcp.ImageContent:
			data := "data:" + v.MIMEType + ";base64," + base64.StdEncoding.EncodeToString(v.Data)
			parts = append(parts, llm.ToolResultOutput{Kind: llm.ToolResultImage, Value: data})
		}
	}
	encoded, _ := json.Marshal(parts)
	state.TerminalResult = string(encoded)
	if output.IsError {
		return operation.StatusFailed
	}
	return operation.StatusCompleted
}

func (r *browserRegistry) TranslateResult(id string, status tool.CallStatus, ops []operation.Operation) (llm.ToolResult, error) {
	result := llm.ToolResult{CallID: id}
	message := status.Error
	if message == "" {
		if len(ops) != 1 {
			return result, errors.New("browser_run expected one operation")
		}
		state, err := operation.DecodeRemoteJobState(ops[0])
		if err != nil {
			return result, err
		}
		switch {
		case state.TerminalError != "":
			message = state.TerminalError
		case state.ResultTruncated:
			message = "browser_run output exceeded Unreal Agent's tool limit"
		case state.TerminalResult == "":
			message = "browser_run " + string(ops[0].Status)
		default:
			err := json.Unmarshal([]byte(state.TerminalResult), &result.Output)
			return result, err
		}
	}
	result.Output = []llm.ToolResultOutput{{Kind: llm.ToolResultText, Value: "Error: " + message}}
	return result, nil
}

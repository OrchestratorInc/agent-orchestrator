// Package agenttools is the set of tools the daemon's MCP endpoint offers to
// approved outside apps (ADR 0007): projects, sessions, orchestrators and
// events. Each tool replays the same daemon request the `ao` CLI would make,
// in-process, so the two front doors behave alike.
package agenttools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// Tool is one MCP tool.
type Tool struct {
	Name        string
	Title       string
	Description string
	InputSchema map[string]any
	// Scope is the access a caller needs to see and call the tool.
	Scope domain.MCPScope
	// RemoteSafe marks a tool that may later be offered to callers on other
	// machines: it does not touch this machine's files, screen or shell.
	RemoteSafe  bool
	Destructive bool
	Call        func(ctx context.Context, args json.RawMessage) mcprpc.Result
}

// Subscriber delivers live change-log events.
type Subscriber interface {
	Subscribe(func(cdc.Event)) (unsubscribe func())
}

// Deps are what the tools call.
type Deps struct {
	API API
	// Changes and Live back wait_for_event and orchestrator_ask. Nil leaves
	// those tools answering that events are unavailable.
	Changes cdc.Source
	Live    Subscriber
	Version string
	Log     *slog.Logger
}

// Registry offers tools to MCP callers according to their scope. It
// implements mcprpc.Tools.
type Registry struct {
	tools []Tool
	index map[string]int
	log   *slog.Logger
}

// New returns the registry of every tool.
func New(deps Deps) *Registry {
	if deps.Log == nil {
		deps.Log = slog.Default()
	}
	t := &toolset{deps: deps}
	return newRegistry(deps.Log, t.all())
}

func newRegistry(log *slog.Logger, tools []Tool) *Registry {
	r := &Registry{tools: tools, index: make(map[string]int, len(tools)), log: log}
	for i, tool := range tools {
		r.index[tool.Name] = i
	}
	return r
}

// List returns the tools the caller on ctx may use.
func (r *Registry) List(ctx context.Context) []mcprpc.Tool {
	caller, ok := mcpauth.CallerFrom(ctx)
	if !ok {
		return []mcprpc.Tool{}
	}
	out := make([]mcprpc.Tool, 0, len(r.tools))
	for _, tool := range r.tools {
		if caller.Scope.Allows(tool.Scope) {
			out = append(out, describe(tool))
		}
	}
	return out
}

func describe(tool Tool) mcprpc.Tool {
	annotations := map[string]any{
		"readOnlyHint":  tool.Scope == domain.MCPScopeRead,
		"openWorldHint": false,
	}
	if tool.Scope != domain.MCPScopeRead {
		annotations["destructiveHint"] = tool.Destructive
	}
	return mcprpc.Tool{Name: tool.Name, Title: tool.Title, Description: tool.Description, InputSchema: tool.InputSchema, Annotations: annotations}
}

// Call runs a tool after checking the caller may use it. A tool the caller
// may not see is reported as unknown, exactly as if it did not exist.
func (r *Registry) Call(ctx context.Context, name string, args json.RawMessage) (mcprpc.Result, error) {
	caller, ok := mcpauth.CallerFrom(ctx)
	i, known := r.index[name]
	if !ok || !known || !caller.Scope.Allows(r.tools[i].Scope) {
		return mcprpc.Result{}, mcprpc.ErrUnknownTool
	}
	start := time.Now()
	result := r.tools[i].Call(ctx, args)
	r.log.Info("mcp tool call", "app", caller.App, "grant", caller.GrantID, "tool", name,
		"ok", !result.IsError, "duration_ms", time.Since(start).Milliseconds())
	return result, nil
}

// decodeArgs reads a tool's arguments strictly: unknown fields are an error,
// so a typo is reported instead of silently ignored.
func decodeArgs(raw json.RawMessage, out any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return fmt.Errorf("invalid arguments: %w", err)
	}
	return nil
}

// failure turns an error into a tool result the model can read.
func failure(err error) mcprpc.Result {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return mcprpc.ErrorResult(apiErr.Error())
	}
	return mcprpc.ErrorResult(err.Error())
}

// maxResultChars bounds a result's text.
const maxResultChars = 32 << 10

// result returns v as JSON text, the form models read most reliably.
func result(v any) mcprpc.Result {
	raw, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return failure(err)
	}
	text := string(raw)
	if len(text) > maxResultChars {
		text = cutAtRune(text, maxResultChars) + "\n…(truncated: narrow the request, for example with a smaller limit)"
	}
	return mcprpc.TextResult(text, nil)
}

// schema builds a JSON Schema object for a tool's arguments.
func schema(props map[string]any, required ...string) map[string]any {
	if props == nil {
		props = map[string]any{}
	}
	s := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		s["required"] = required
	}
	return s
}

func str(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}

func integer(description string, minimum, maximum int) map[string]any {
	return map[string]any{"type": "integer", "description": description, "minimum": minimum, "maximum": maximum}
}

func boolean(description string) map[string]any {
	return map[string]any{"type": "boolean", "description": description}
}

func stringList(description string) map[string]any {
	return map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": description}
}

// Package mcprpc answers MCP JSON-RPC messages for the daemon's HTTP MCP
// endpoint: initialize, ping, tools/list and tools/call. It knows nothing
// about HTTP, OAuth or Orchestrator; the transport hands it one message and
// the tools it may offer.
//
// It implements only what a tool server needs: no resources, prompts,
// sampling, server-initiated requests or JSON-RPC batches. The stdio chat
// tools served by ao-mcp live in mcpserver, which stays separate so that
// executable remains slim.
package mcprpc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
)

// ProtocolVersions are the MCP revisions this server speaks, newest first.
var ProtocolVersions = []string{"2025-11-25", "2025-06-18", "2025-03-26"}

// JSON-RPC 2.0 error codes.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternalError  = -32603
)

// ErrUnknownTool is returned by Tools.Call for a name it does not offer to
// this caller. The server reports it as invalid params, as the spec asks.
var ErrUnknownTool = errors.New("unknown tool")

// Tool describes one tool in tools/list.
type Tool struct {
	Name        string         `json:"name"`
	Title       string         `json:"title,omitempty"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
	Annotations map[string]any `json:"annotations,omitempty"`
}

// Content is one block of a tool result. Only text is produced.
type Content struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// Result is a tools/call result. A tool's own failure is a Result with
// IsError set, never a protocol error, so the model can read and react to it.
type Result struct {
	Content           []Content `json:"content"`
	StructuredContent any       `json:"structuredContent,omitempty"`
	IsError           bool      `json:"isError,omitempty"`
}

// TextResult returns a successful result holding text and, when non-nil,
// structured content.
func TextResult(text string, structured any) Result {
	return Result{Content: []Content{{Type: "text", Text: text}}, StructuredContent: structured}
}

// ErrorResult returns a failed tool result with a readable message.
func ErrorResult(message string) Result {
	return Result{Content: []Content{{Type: "text", Text: message}}, IsError: true}
}

// Tools is the set of tools offered on one request. Implementations decide
// visibility per caller, which the transport carries on ctx.
type Tools interface {
	List(ctx context.Context) []Tool
	// Call runs a tool. It returns ErrUnknownTool for a name not offered to
	// this caller; any other error is reported as an internal error.
	Call(ctx context.Context, name string, args json.RawMessage) (Result, error)
}

// Server answers MCP messages for one server identity.
type Server struct {
	Name    string
	Version string
	// Instructions is optional guidance returned by initialize.
	Instructions string
	Tools        Tools
}

// Response is a JSON-RPC response.
type Response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *Error          `json:"error,omitempty"`
}

// Error is a JSON-RPC error object.
type Error struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  *string         `json:"method"`
	Params  json.RawMessage `json:"params"`
}

var nullID = json.RawMessage("null")

// Handle answers one message. It returns nil for a notification or a
// client response, which need no reply.
func (s *Server) Handle(ctx context.Context, body []byte) *Response {
	body = bytes.TrimSpace(body)
	if len(body) > 0 && body[0] == '[' {
		if !json.Valid(body) {
			return errorResponse(nullID, CodeParseError, "parse error")
		}
		return errorResponse(nullID, CodeInvalidRequest, "JSON-RPC batches are not supported")
	}
	var req request
	if err := json.Unmarshal(body, &req); err != nil {
		if !json.Valid(body) {
			return errorResponse(nullID, CodeParseError, "parse error")
		}
		return errorResponse(idOrNull(req.ID), CodeInvalidRequest, "invalid request")
	}
	if req.Method == nil {
		// A response to a server request. This server sends none, so drop it.
		return nil
	}
	if req.ID == nil {
		return nil
	}
	if req.JSONRPC != "2.0" || !validID(req.ID) {
		return errorResponse(idOrNull(req.ID), CodeInvalidRequest, "invalid request")
	}
	switch *req.Method {
	case "initialize":
		return s.initialize(req)
	case "ping":
		return &Response{JSONRPC: "2.0", ID: req.ID, Result: struct{}{}}
	case "tools/list":
		tools := s.Tools.List(ctx)
		if tools == nil {
			tools = []Tool{}
		}
		return &Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"tools": tools}}
	case "tools/call":
		return s.callTool(ctx, req)
	default:
		return errorResponse(req.ID, CodeMethodNotFound, fmt.Sprintf("method %q not found", *req.Method))
	}
}

// NegotiateVersion returns the version to answer a client that asked for
// requested: the same one when supported, otherwise the newest.
func NegotiateVersion(requested string) string {
	if slices.Contains(ProtocolVersions, requested) {
		return requested
	}
	return ProtocolVersions[0]
}

func (s *Server) initialize(req request) *Response {
	var p struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return errorResponse(req.ID, CodeInvalidParams, "invalid initialize params")
		}
	}
	result := map[string]any{
		"protocolVersion": NegotiateVersion(p.ProtocolVersion),
		"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
		"serverInfo":      map[string]any{"name": s.Name, "version": s.Version},
	}
	if s.Instructions != "" {
		result["instructions"] = s.Instructions
	}
	return &Response{JSONRPC: "2.0", ID: req.ID, Result: result}
}

func (s *Server) callTool(ctx context.Context, req request) *Response {
	var p struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(req.Params, &p); err != nil || p.Name == "" {
		return errorResponse(req.ID, CodeInvalidParams, "tools/call needs a tool name")
	}
	args := bytes.TrimSpace(p.Arguments)
	if len(args) == 0 || string(args) == "null" {
		args = json.RawMessage("{}")
	}
	result, err := s.Tools.Call(ctx, p.Name, args)
	if errors.Is(err, ErrUnknownTool) {
		return errorResponse(req.ID, CodeInvalidParams, fmt.Sprintf("unknown tool %q", p.Name))
	}
	if err != nil {
		return errorResponse(req.ID, CodeInternalError, "tool failed: "+err.Error())
	}
	if result.Content == nil {
		result.Content = []Content{}
	}
	return &Response{JSONRPC: "2.0", ID: req.ID, Result: result}
}

func errorResponse(id json.RawMessage, code int, message string) *Response {
	return &Response{JSONRPC: "2.0", ID: id, Error: &Error{Code: code, Message: message}}
}

func idOrNull(id json.RawMessage) json.RawMessage {
	if validID(id) {
		return id
	}
	return nullID
}

// validID accepts the JSON-RPC id forms MCP allows: a string or a number.
func validID(id json.RawMessage) bool {
	var v any
	if len(id) == 0 || json.Unmarshal(id, &v) != nil {
		return false
	}
	switch v.(type) {
	case string, float64:
		return true
	}
	return false
}

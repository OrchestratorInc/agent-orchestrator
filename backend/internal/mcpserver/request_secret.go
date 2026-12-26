package mcpserver

import (
	"context"
	"encoding/json"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/secretrequest"
)

var requestSecretTool = &mcp.Tool{
	Name:        secretrequest.ToolName,
	Title:       "Request a secret from the user",
	Description: secretrequest.Description,
	InputSchema: secretrequest.InputSchema(),
	Annotations: &mcp.ToolAnnotations{Title: "Request a secret from the user", DestructiveHint: new(false), OpenWorldHint: new(false)},
	Meta:        mcp.Meta{"anthropic/alwaysLoad": true},
}

func (s *server) callRequestSecret(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	var args secretrequest.Request
	if len(req.Params.Arguments) > 0 {
		if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
			return mcpToolError(errors.Errorf("invalid arguments: %w", err)), nil
		}
	}
	request, err := secretrequest.Validate(args)
	if err != nil {
		return mcpToolError(err), nil
	}
	var response secretrequest.Response
	if err := s.daemon.PostJSON(ctx, sessionPath(s.cfg.callerSession(), "/conversation/secrets"), request, &response); err != nil {
		return mcpToolError(err), nil
	}
	text, err := secretrequest.ResultText(response)
	if err != nil {
		return mcpToolError(err), nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(text)}}, nil
}

package mcpserver

import (
	"context"
	"encoding/json"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

var askUserTool = &mcp.Tool{
	Name:        askuser.ToolName,
	Title:       "Ask the user",
	Description: askuser.Description,
	InputSchema: askuser.InputSchema(),
	Annotations: &mcp.ToolAnnotations{Title: "Ask the user", ReadOnlyHint: true, OpenWorldHint: new(false)},
	Meta:        mcp.Meta{"anthropic/alwaysLoad": true},
}

// askUserReviewTool and askUserCloudReviewTool are askUserTool where the card can offer a review.
var (
	askUserReviewTool      = askUserToolWith(askuser.ReviewInputSchema())
	askUserCloudReviewTool = askUserToolWith(askuser.CloudReviewInputSchema())
)

func askUserToolWith(schema map[string]any) *mcp.Tool {
	tool := *askUserTool
	tool.InputSchema = schema
	return &tool
}

func askUserPath(sessionID string) string { return sessionPath(sessionID, "/conversation/questions") }

func (s *server) callAskUser(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	var args askuser.Request
	if len(req.Params.Arguments) > 0 {
		if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
			return mcpToolError(errors.Errorf("invalid arguments: %w", err)), nil
		}
	}
	questions, err := askuser.Validate(args.Questions)
	if err != nil {
		return mcpToolError(err), nil
	}
	sessionID := s.cfg.callerSession()
	if sessionID == "" {
		return mcpToolError(errors.New("ask_user must run inside an Orchestrator chat session (AO_SESSION_ID is not set)")), nil
	}
	var response askuser.Response
	if err := s.daemon.PostJSON(ctx, askUserPath(sessionID), askuser.Request{Questions: questions}, &response); err != nil {
		return mcpToolError(err), nil
	}
	text, err := askuser.ResultText(response)
	if err != nil {
		return mcpToolError(err), nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(text)}}, nil
}

package mcpserver

import (
	"context"
	"encoding/json"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/quickreply"
)

var suggestRepliesTool = &mcp.Tool{
	Name:        quickreply.ToolName,
	Title:       "Suggest replies",
	Description: quickreply.Description,
	InputSchema: quickreply.InputSchema(),
	Annotations: &mcp.ToolAnnotations{Title: "Suggest replies", ReadOnlyHint: true, OpenWorldHint: new(false)},
	Meta:        mcp.Meta{"anthropic/alwaysLoad": true},
}

// addAskTools offers ask, and suggest_replies beside it when suggest is set: each then says when the other fits.
func (s *server) addAskTools(ask *mcp.Tool, suggest bool) {
	if suggest {
		blocking := *ask
		blocking.Description += quickreply.AskUserNote
		ask = &blocking
		s.mcp.AddTool(suggestRepliesTool, s.callSuggestReplies)
	}
	s.mcp.AddTool(ask, s.callAskUser)
}

func quickRepliesPath(sessionID string) string {
	return sessionPath(sessionID, "/conversation/quick-replies")
}

func (s *server) callSuggestReplies(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	var args quickreply.Request
	if len(req.Params.Arguments) > 0 {
		if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
			return mcpToolError(errors.Errorf("invalid arguments: %w", err)), nil
		}
	}
	replies, err := quickreply.Validate(args.Replies)
	if err != nil {
		return mcpToolError(err), nil
	}
	sessionID := s.cfg.callerSession()
	if sessionID == "" {
		return mcpToolError(errors.New("suggest_replies must run inside an Orchestrator chat session (AO_SESSION_ID is not set)")), nil
	}
	if err := s.daemon.PostJSON(ctx, quickRepliesPath(sessionID), quickreply.Request{Replies: replies}, nil); err != nil {
		return mcpToolError(err), nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(quickreply.ResultText)}}, nil
}

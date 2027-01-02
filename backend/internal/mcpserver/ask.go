package mcpserver

import (
	"context"
	"encoding/json"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/askuser"
)

var askUserTool = &mcp.Tool{
	Name:        askuser.ToolName,
	Title:       "Ask the user",
	Description: askuser.Description,
	InputSchema: askuser.InputSchema(),
	Annotations: &mcp.ToolAnnotations{Title: "Ask the user", ReadOnlyHint: true, OpenWorldHint: new(false)},
	Meta:        mcp.Meta{"anthropic/alwaysLoad": true},
}

// askUserReviewTool is askUserTool where the card can offer a review; a hosted worker's cannot.
var askUserReviewTool = func() *mcp.Tool {
	tool := *askUserTool
	tool.InputSchema = askuser.ReviewInputSchema()
	return &tool
}()

func askUserPath(sessionID string) string { return sessionPath(sessionID, "/conversation/questions") }

// longAsks holds the sessions whose last ask_user call was sent back as too long, so that the next one is always shown.
// A long call the daemon did not take keeps its session here, for the retry.
// It outlives a server, which the HTTP service makes anew for each request.
var longAsks sync.Map

// sendBackLongAsk refuses a session's far too long question, never two calls in a row.
func sendBackLongAsk(sessionID string, questions []askuser.Question) error {
	if _, sentBack := longAsks.LoadAndDelete(sessionID); sentBack {
		return nil
	}
	err := askuser.TooLong(questions)
	if err != nil {
		longAsks.Store(sessionID, struct{}{})
	}
	return err
}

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
	if err := sendBackLongAsk(sessionID, questions); err != nil {
		return mcpToolError(err), nil
	}
	var response askuser.Response
	if err := s.daemon.PostJSON(ctx, askUserPath(sessionID), askuser.Request{Questions: questions}, &response); err != nil {
		if askuser.TooLong(questions) != nil {
			longAsks.Store(sessionID, struct{}{})
		}
		return mcpToolError(err), nil
	}
	text, err := askuser.ResultText(response)
	if err != nil {
		return mcpToolError(err), nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(text)}}, nil
}

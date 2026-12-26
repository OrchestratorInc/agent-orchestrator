package mcpserver

import (
	"context"
	"encoding/json"
	"net/url"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// ReadOnlyHint keeps agents from asking the user to approve what is only a note to Orchestrator.
var finishWakeTool = &mcp.Tool{
	Name:  "finish_wake",
	Title: "Finish a wake",
	Description: "For orchestrators only: says what the user hears of a background wake. Call it once, after your last command, with the wake key from the wake message, then reply with only " + orchestratorv2.DigestMarker + ". " +
		"The last call before your turn ends counts.",
	InputSchema: map[string]any{
		"type": "object",
		"properties": map[string]any{
			"wake":   stringProp("The wake key, such as wk_1a2b3c."),
			"show":   enumProp("now shows text in the chat, ask also notifies the user because you need their answer, digest keeps it for later (shown now while the digest is off), silent shows nothing.", "now", "ask", "digest", "silent"),
			"text":   stringProp("What the user reads. Required unless show is silent."),
			"reason": stringProp("Why, in a few words, for the log."),
		},
		"required":             []string{"wake", "show"},
		"additionalProperties": false,
	},
	Annotations: &mcp.ToolAnnotations{Title: "Finish a wake", ReadOnlyHint: true, OpenWorldHint: new(false)},
	Meta:        mcp.Meta{"anthropic/alwaysLoad": true},
}

func (s *server) callFinishWake(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	var args struct {
		Wake   string `json:"wake"`
		Show   string `json:"show"`
		Text   string `json:"text"`
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
		return mcpToolError(errors.Errorf("invalid arguments: %w", err)), nil
	}
	if args.Wake == "" {
		return mcpToolError(errors.New("wake is required: use the wake key from the wake message")), nil
	}
	body := map[string]any{"show": args.Show, "text": args.Text, "reason": args.Reason}
	if err := s.daemon.PostJSON(ctx, sessionPath(s.cfg.callerSession(), "/wakes/"+url.PathEscape(args.Wake)+"/finish"), body, nil); err != nil {
		return mcpToolError(err), nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText("Recorded. End your turn now by replying with only " + orchestratorv2.DigestMarker + ", which the user never sees.")}}, nil
}

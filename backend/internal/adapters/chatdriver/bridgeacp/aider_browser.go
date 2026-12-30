package bridgeacp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

// Aider has no function tools. Its --yes-always mode declines shell suggestions
// requiring explicit consent. Supply one read-only tool definition per turn,
// and ask the ACP client about the exact script before running it.
func prepareAiderBrowser(harness domain.AgentHarness, turn Turn, invocation *Invocation) (id, path string, err error) {
	if harness != domain.HarnessAider || !autonomous(turn.Mode) || turn.Env[config.EnvBrowserRunCommand] == "" {
		return "", "", nil
	}
	tool := mcpserver.BrowserRunDefinition()
	if tool == nil {
		return "", "", nil
	}
	id = uuid.NewString()
	data, err := json.Marshal(map[string]any{"id": id, "tool": tool})
	if err != nil {
		return "", "", err
	}
	path = filepath.Join(turn.StateDir, "browser_run-"+id+".json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return "", "", err
	}
	invocation.Args = append(invocation.Args, "--read", path)
	return id, path, nil
}

// Only a complete response for this turn is a request. Never interpret a
// shell block, quoted example, previous request or raw process output.
func aiderBrowserArgs(id, reply string) map[string]any {
	var call map[string]any
	if id == "" || !jsontext.Value(reply).IsValid() || json.Unmarshal([]byte(reply), &call) != nil {
		return nil
	}
	if len(call) != 2 || call["id"] != id {
		return nil
	}
	args, ok := call["browser_run"].(map[string]any)
	if !ok {
		return nil
	}
	for k := range args {
		switch k {
		case "code", "title", "reset", "timeout_ms":
		default:
			return nil
		}
	}
	return args
}

func (a *agent) runAiderBrowser(turn Turn, n *notifySink, id string, args map[string]any) error {
	title, kind := "browser_run", acpsdk.ToolKindOther
	n.ToolStarted(id, title, args)
	client, ok := n.conn.(interface {
		RequestPermission(context.Context, acpsdk.RequestPermissionRequest) (acpsdk.RequestPermissionResponse, error)
	})
	if !ok {
		n.ToolFinished(id, "Approval unavailable", true)
		return nil
	}
	answer, err := client.RequestPermission(n.ctx, acpsdk.RequestPermissionRequest{
		SessionId: n.sessionID,
		ToolCall:  acpsdk.ToolCallUpdate{ToolCallId: acpsdk.ToolCallId(id), Title: &title, Kind: &kind, RawInput: args},
		Options: []acpsdk.PermissionOption{
			{Kind: acpsdk.PermissionOptionKindAllowOnce, Name: "Allow once", OptionId: "allow_once"},
			{Kind: acpsdk.PermissionOptionKindRejectOnce, Name: "Reject", OptionId: "reject_once"},
		},
	})
	if err != nil || answer.Outcome.Selected == nil || answer.Outcome.Selected.OptionId != "allow_once" || n.ctx.Err() != nil {
		n.ToolFinished(id, "Browser call not approved", true)
		return nil
	}
	input, _ := json.Marshal(args)
	result, err := mcpserver.RunBrowserScript(n.ctx, input)
	if err != nil {
		n.ToolFinished(id, err.Error(), true)
		return nil
	}
	var text []string
	var images []toolImage
	for _, block := range result.Content {
		switch v := block.(type) {
		case *mcp.TextContent:
			text = append(text, v.Text)
		case *mcp.ImageContent:
			images = append(images, toolImage{data: base64.StdEncoding.EncodeToString(v.Data), mimeType: v.MIMEType})
		}
	}
	n.ToolFinished(id, strings.Join(text, "\n"), result.IsError, images...)
	if result.IsError || n.ctx.Err() != nil {
		return n.ctx.Err()
	}

	return a.answerAiderBrowser(turn, n, result)
}

// Give the model one read-only answer turn with the observation and any
// images. Don't re-send the original request or accept another tool call.
func (a *agent) answerAiderBrowser(turn Turn, n *notifySink, result *mcp.CallToolResult) error {
	turn.NativeID = n.nativeID
	invocation, err := a.cfg.Recipe.Build(turn)
	if err != nil {
		return err
	}
	invocation.Args = append(invocation.Args, "--edit-format", "ask", "--no-suggest-shell-commands")
	dir, err := os.MkdirTemp(turn.StateDir, "result-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	for i, part := range result.Content {
		var ext string
		var data []byte
		switch v := part.(type) {
		case *mcp.TextContent:
			ext, data = "txt", []byte(v.Text)
		case *mcp.ImageContent:
			// The browser service accepts only PNG, JPEG, GIF and WebP.
			ext, data = strings.TrimPrefix(v.MIMEType, "image/"), v.Data
		default:
			continue
		}
		path := filepath.Join(dir, fmt.Sprintf("browser_run-%d.%s", i, ext))
		if err := os.WriteFile(path, data, 0o600); err != nil {
			return err
		}
		invocation.Args = append(invocation.Args, "--read", path)
	}
	if err := os.WriteFile(turn.PromptFile, []byte("Answer using the browser_run result."), 0o600); err != nil {
		return err
	}
	return a.runProvider(n.ctx, turn, n, invocation, "")
}

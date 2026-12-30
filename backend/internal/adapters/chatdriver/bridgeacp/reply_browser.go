package bridgeacp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/perplexity"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

// Aider --yes-always declines shell suggestions. Perplexity runs commands
// through a separate device connection. Neither has session-local MCP.
// Supply a definition for this turn only, then ask ACP about the exact call.
func (a *agent) prepareReplyBrowser(ctx context.Context, turn Turn, invocation *Invocation) (id, path string, err error) {
	harness := a.cfg.Recipe.Harness
	if (harness != domain.HarnessAider && harness != domain.HarnessPerplexity) ||
		!autonomous(turn.Mode) || turn.Env[config.EnvBrowserRunCommand] == "" {
		return "", "", nil
	}
	// Never add an attachment to a possible interaction answer.
	if harness == domain.HarnessPerplexity && turn.NativeID != "" && !perplexity.NothingPending(ctx, a.cfg.Provider, turn.NativeID) {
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
	a.attachBrowserFile(invocation, path)
	return id, path, nil
}

func (a *agent) attachBrowserFile(invocation *Invocation, path string) {
	if a.cfg.Recipe.Harness == domain.HarnessPerplexity {
		// Keep the final "-" that reads the prompt from stdin.
		invocation.Args = slices.Insert(invocation.Args, len(invocation.Args)-1, "--attach", path)
		return
	}
	invocation.Args = append(invocation.Args, "--read", path)
}

// Only a complete response for this turn is a request. Never interpret a
// shell block, quoted example, previous request or raw process output.
func replyBrowserArgs(id, reply string) map[string]any {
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

func (a *agent) runReplyBrowser(turn Turn, n *notifySink, id string, args map[string]any) error {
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

	return a.answerReplyBrowser(turn, n, result)
}

// Return observations to this conversation only. Don't re-send the original
// request or accept another browser call on the answer turn.
func (a *agent) answerReplyBrowser(turn Turn, n *notifySink, result *mcp.CallToolResult) error {
	turn.NativeID = n.nativeID
	turn.Prompt = "Answer using the browser_run result."
	if a.cfg.Recipe.Harness == domain.HarnessPerplexity {
		if !perplexity.NothingPending(n.ctx, a.cfg.Provider, turn.NativeID) {
			return n.ctx.Err() // The user already has the result via ACP.
		}
		// Resume the session created by the request, even after a model switch.
		turn.NativeModel, turn.NativeEffort, turn.NativeDevice = turn.Model, turn.Effort, turn.Device
	}
	invocation, err := a.cfg.Recipe.Build(turn)
	if err != nil {
		return err
	}
	if a.cfg.Recipe.Harness == domain.HarnessAider {
		invocation.Args = append(invocation.Args, "--edit-format", "ask", "--no-suggest-shell-commands")
		if err := os.WriteFile(turn.PromptFile, []byte(turn.Prompt), 0o600); err != nil {
			return err
		}
	}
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
		a.attachBrowserFile(&invocation, path)
	}
	return a.runProvider(n.ctx, turn, n, invocation, "")
}

package mcpserver

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	browserRunName      = "browser_run"
	browserCommandsPath = "browser/commands"

	// Many MCP clients give up on a call after 60 seconds.
	defaultScriptTimeoutMS = 50_000
	// browserRunCallTimeout outlasts the daemon's 4-minute browser command budget.
	browserRunCallTimeout = 4*time.Minute + 10*time.Second
)

// The markers that fence text a web page controls.
const (
	UntrustedBegin = "<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>"
	UntrustedEnd   = "<<<END UNTRUSTED EXTERNAL CONTENT>>>"
)

var browserImageTypes = []string{"image/png", "image/jpeg", "image/webp", "image/gif"}

// UntrustedText fences text a web page controls. A marker inside the text is
// escaped, so a page cannot end the fence itself.
func UntrustedText(value string) string {
	value = strings.ReplaceAll(value, UntrustedBegin, `\u003c`+UntrustedBegin[1:])
	value = strings.ReplaceAll(value, UntrustedEnd, `\u003c`+UntrustedEnd[1:])
	return UntrustedBegin + "\n" + value + "\n" + UntrustedEnd
}

type browserRunInput struct {
	Code      string `json:"code" jsonschema:"Async JavaScript to run"`
	Title     string `json:"title,omitempty" jsonschema:"What the script does, in a few words the user sees, such as: Checking availability"`
	TimeoutMS int    `json:"timeout_ms,omitempty" jsonschema:"Longest time the script may take, up to 120000. Defaults to 50000"`
	Reset     bool   `json:"reset,omitempty" jsonschema:"Forget the variables of earlier scripts first"`
}

type browserCommandRequest struct {
	SessionID string         `json:"sessionId"`
	Action    string         `json:"action"`
	Args      map[string]any `json:"args"`
}

type browserRunResult struct {
	OK         bool   `json:"ok"`
	Output     string `json:"output"`
	Truncated  bool   `json:"truncated"`
	Notice     string `json:"notice"`
	DurationMS int    `json:"durationMs"`
	Images     []struct {
		MIMEType string `json:"mimeType"`
		Data     []byte `json:"data"`
		Note     string `json:"note"`
	} `json:"images"`
	Error *struct {
		Message string `json:"message"`
		Stack   string `json:"stack"`
	} `json:"error"`
}

func needsBrowserRun(method string, req mcp.Request) bool {
	if method == "tools/list" {
		return true
	}
	call, ok := req.(*mcp.CallToolRequest)
	return ok && method == "tools/call" && call.Params != nil && call.Params.Name == browserRunName
}

// loadBrowserRun offers browser_run while this session's browser can run
// scripts, described by the guide that browser reports. Only a listing takes it
// away again: a call to a tool the agent still has should say why it can't run.
func (s *server) loadBrowserRun(ctx context.Context, listing bool) {
	if s.cfg.sessionID() == "" || strings.TrimSpace(s.cfg.BrowserCapability) == "" || strings.TrimSpace(s.cfg.AgentBrowserURL) != "" {
		return
	}
	var status struct {
		ScriptGuide string `json:"scriptGuide"`
	}
	if err := s.daemon.GetJSON(ctx, "browser/status?sessionId="+url.QueryEscape(s.cfg.sessionID()), &status); err != nil {
		return
	}
	s.scriptMu.Lock()
	defer s.scriptMu.Unlock()
	if status.ScriptGuide == s.scriptGuide || (status.ScriptGuide == "" && !listing) {
		return
	}
	s.scriptGuide = status.ScriptGuide
	if s.scriptGuide == "" {
		s.mcp.RemoveTools(browserRunName)
		return
	}
	mcp.AddTool(s.mcp, &mcp.Tool{
		Name:        browserRunName,
		Title:       "Run browser script",
		Description: s.scriptGuide,
		Annotations: &mcp.ToolAnnotations{DestructiveHint: boolPtr(true), OpenWorldHint: boolPtr(true)},
	}, s.callBrowserRun)
}

func (s *server) callBrowserRun(ctx context.Context, _ *mcp.CallToolRequest, input browserRunInput) (*mcp.CallToolResult, any, error) {
	if input.TimeoutMS == 0 {
		input.TimeoutMS = defaultScriptTimeoutMS
	}
	var response struct {
		Result browserRunResult `json:"result"`
	}
	if err := s.daemon.PostJSON(ctx, browserCommandsPath, browserCommandRequest{
		SessionID: s.cfg.sessionID(),
		Action:    "run",
		Args:      map[string]any{"code": input.Code, "reset": input.Reset, "timeoutMs": input.TimeoutMS},
	}, &response); err != nil {
		return nil, nil, err
	}
	return renderBrowserRun(response.Result), nil, nil
}

func renderBrowserRun(result browserRunResult) *mcp.CallToolResult {
	content := []mcp.Content{}
	if result.Notice != "" {
		content = append(content, mcpText(result.Notice))
	}
	output := result.Output
	if result.Error != nil {
		failure := result.Error.Stack
		if !strings.Contains(failure, result.Error.Message) {
			failure = strings.TrimSpace(result.Error.Message + "\n" + failure)
		}
		output = strings.TrimSpace(output + "\n" + failure)
	}
	if output != "" {
		content = append(content, mcpText(UntrustedText(output)))
	}
	if result.Truncated {
		content = append(content, mcpText("The output was too long and was cut. Print less: read one part of the page, or only the fields you need."))
	}
	for _, image := range result.Images {
		if len(image.Data) == 0 || len(image.Data) > maxMCPImageBytes || !slices.Contains(browserImageTypes, image.MIMEType) {
			continue
		}
		if image.Note != "" {
			content = append(content, mcpText(image.Note))
		}
		content = append(content, &mcp.ImageContent{MIMEType: image.MIMEType, Data: image.Data})
	}
	if len(content) == 0 {
		content = append(content, mcpText(fmt.Sprintf("Done in %d ms. Nothing was printed; use console.log() to see a result.", result.DurationMS)))
	}
	return &mcp.CallToolResult{Content: content, IsError: !result.OK}
}

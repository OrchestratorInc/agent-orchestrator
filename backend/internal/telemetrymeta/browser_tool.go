package telemetrymeta

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Browser tool families an agent can use instead of, or as well as,
// Orchestrator's own browser. The closed list ao.usage.browser_tool_switch
// reports; anything else is not counted.
const (
	BrowserToolPlaywrightMCP     = "playwright_mcp"
	BrowserToolChromeDevToolsMCP = "chrome_devtools_mcp"
	BrowserToolClaudeInChrome    = "claude_in_chrome"
	BrowserToolComputerUse       = "computer_use"
	BrowserToolPlaywrightScript  = "playwright_script"
	BrowserToolHeadlessChrome    = "headless_chrome"
	BrowserToolOtherMCP          = "other_browser_mcp"
	// BrowserToolAO is Orchestrator's own browser (`ao browser`, or a
	// browser_run tool where one exists). It is tracked only to tell whether a
	// session used it before another family, never sent as a family itself.
	BrowserToolAO = "ao_browser"
)

// BrowserToolFamilies is every family that is sent, in a stable order.
var BrowserToolFamilies = []string{
	BrowserToolPlaywrightMCP, BrowserToolChromeDevToolsMCP, BrowserToolClaudeInChrome,
	BrowserToolComputerUse, BrowserToolPlaywrightScript, BrowserToolHeadlessChrome, BrowserToolOtherMCP,
}

// aoComputerUseTools are Orchestrator's own computer-use MCP tools.
var aoComputerUseTools = map[string]bool{
	"list_windows": true, "launch_app": true, "bring_to_front": true, "get_window_state": true,
	"click": true, "type_text": true, "press_key": true, "run_steps": true,
}

// claudeMCPName is how Claude Code (over ACP) titles an MCP call:
// mcp__<server>__<tool>.
var claudeMCPName = regexp.MustCompile(`^mcp__(.+?)__([A-Za-z0-9_.-]+)$`)

var (
	playwrightScript = regexp.MustCompile(`(?i)(^|[\s;&|(])(npx\s+(-y\s+)?playwright|python3?\s+-m\s+playwright|playwright\s+(test|codegen|open|screenshot|pdf))\b`)
	headlessChrome   = regexp.MustCompile(`(?i)(chrome|chromium|chromium-browser|google-chrome|google chrome)[^\n]*--headless`)
	aoBrowserCommand = regexp.MustCompile(`(^|[\s;&|(])ao\s+browser\b`)
)

// BrowserToolFamily classifies one chat activity into a browser tool family,
// or "" when it is not browser use. It reads the tool's server and name (from
// the detail, or Claude Code's mcp__server__tool title) and, for shell
// commands, the command text. Nothing it reads is kept; only the family is.
func BrowserToolFamily(kind domain.ActivityKind, summary string, detail []byte) string {
	var d struct {
		Server   string `json:"server"`
		ToolName string `json:"toolName"`
		Command  string `json:"command"`
	}
	if len(detail) > 0 {
		_ = json.Unmarshal(detail, &d)
	}
	switch kind {
	case domain.ActivityKindCommand:
		command := d.Command
		if command == "" {
			command = summary
		}
		switch {
		case aoBrowserCommand.MatchString(command):
			return BrowserToolAO
		case playwrightScript.MatchString(command):
			return BrowserToolPlaywrightScript
		case headlessChrome.MatchString(command):
			return BrowserToolHeadlessChrome
		}
		return ""
	case domain.ActivityKindMCPTool:
		server, tool := strings.TrimSpace(d.Server), strings.TrimSpace(d.ToolName)
		if server == "" {
			if m := claudeMCPName.FindStringSubmatch(strings.TrimSpace(summary)); m != nil {
				server, tool = m[1], m[2]
			}
		}
		return mcpBrowserFamily(server, tool)
	}
	return ""
}

func mcpBrowserFamily(server, tool string) string {
	s := strings.ToLower(server)
	t := strings.ToLower(tool)
	switch {
	case s == "":
		return ""
	case s == "ao":
		switch {
		case t == "browser_run":
			return BrowserToolAO
		case aoComputerUseTools[t]:
			return BrowserToolComputerUse
		}
		return ""
	case strings.Contains(s, "playwright"):
		return BrowserToolPlaywrightMCP
	case strings.Contains(s, "devtools"):
		return BrowserToolChromeDevToolsMCP
	case strings.Contains(s, "claude-in-chrome") || strings.Contains(s, "claude_in_chrome"):
		return BrowserToolClaudeInChrome
	case strings.Contains(s, "computer-use") || strings.Contains(s, "computer_use") || s == "cua_repl":
		return BrowserToolComputerUse
	case strings.Contains(s, "browser") || strings.Contains(s, "puppeteer") || strings.Contains(s, "stagehand"):
		return BrowserToolOtherMCP
	}
	return ""
}

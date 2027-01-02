package telemetrymeta

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestBrowserToolFamily(t *testing.T) {
	mcp, cmd := domain.ActivityKindMCPTool, domain.ActivityKindCommand
	tests := []struct {
		name    string
		kind    domain.ActivityKind
		summary string
		detail  string
		want    string
	}{
		// Claude Code over ACP: the title is the raw MCP name.
		{"claude playwright", mcp, "mcp__playwright__browser_navigate", `{"protocol":"acp"}`, BrowserToolPlaywrightMCP},
		{"claude devtools", mcp, "mcp__chrome-devtools__take_screenshot", `{}`, BrowserToolChromeDevToolsMCP},
		{"claude friendly title, raw name in detail", mcp, "Navigate browser", `{"providerToolName":"mcp__playwright__browser_navigate"}`, BrowserToolPlaywrightMCP},
		{"claude in chrome", mcp, "mcp__claude-in-chrome__navigate", `{}`, BrowserToolClaudeInChrome},
		{"claude ao computer use", mcp, "mcp__ao__click", `{}`, BrowserToolComputerUse},
		{"claude computer-use mcp", mcp, "mcp__computer-use__screenshot", `{}`, BrowserToolComputerUse},
		{"claude ao browser_run", mcp, "mcp__ao__browser_run", `{}`, BrowserToolAO},
		{"claude other ao tool", mcp, "mcp__ao__html_render", `{}`, ""},
		{"claude docs tool", mcp, "mcp__claude_ai_Claude_Docs__update", `{}`, ""},
		{"claude browserbase", mcp, "mcp__browserbase__stagehand_act", `{}`, BrowserToolOtherMCP},
		{"plain title", mcp, "Read frontend/src/main/browser-view-host.ts", `{}`, ""},
		// Codex: explicit server and tool.
		{"codex playwright", mcp, "Called playwright/browser_click", `{"server":"playwright","toolName":"browser_click"}`, BrowserToolPlaywrightMCP},
		{"codex cua", mcp, "Called cua_repl/js", `{"server":"cua_repl","toolName":"js"}`, BrowserToolComputerUse},
		{"codex ao click", mcp, "Called ao/click", `{"server":"ao","toolName":"click"}`, BrowserToolComputerUse},
		{"codex github", mcp, "Called codex_apps/github.search_prs", `{"server":"codex_apps","toolName":"github.search_prs"}`, ""},
		// OpenCode: bare names, no server.
		{"opencode webfetch", mcp, "webfetch", `{"protocol":"acp"}`, ""},
		// Shell commands.
		{"npx playwright", cmd, "", `{"command":"npx playwright test --project=chromium"}`, BrowserToolPlaywrightScript},
		{"python playwright", cmd, "python3 -m playwright install", `{}`, BrowserToolPlaywrightScript},
		{"headless chrome", cmd, "", `{"command":"'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' --headless --screenshot https://x"}`, BrowserToolHeadlessChrome},
		{"ao browser", cmd, "", `{"command":"ao browser open https://example.com"}`, BrowserToolAO},
		{"grep mentioning playwright", cmd, "", `{"command":"grep -rn playwright src"}`, ""},
		{"quoted ao browser", cmd, "", `{"command":"echo 'ao browser open https://example.com'"}`, ""},
		{"quoted npx playwright", cmd, "", `{"command":"echo \"npx playwright test\""}`, ""},
		{"quoted headless in commit message", cmd, "", `{"command":"git commit -m 'run chrome --headless'"}`, ""},
		{"ao browser in a comment", cmd, "", `{"command":"echo ok # note; ao browser snapshot"}`, ""},
		{"ao browser after a separator", cmd, "", `{"command":"echo ok; ao browser snapshot"}`, BrowserToolAO},
		{"ao browser on the line after a comment", cmd, "", "{\"command\":\"echo ok # note\\nao browser snapshot\"}", BrowserToolAO},
		{"hash inside a word", cmd, "", `{"command":"echo a#b; ao browser snapshot"}`, BrowserToolAO},
		{"playwright then ao browser", cmd, "", `{"command":"npx playwright test && ao browser snapshot"}`, "playwright_script,ao_browser"},
		{"ao browser then headless twice", cmd, "", `{"command":"ao browser open x; chromium --headless a; chromium --headless b"}`, "ao_browser,headless_chrome"},
		{"ao browser after cd", cmd, "", `{"command":"cd app && ao browser snapshot"}`, BrowserToolAO},
		{"npx -y playwright with env", cmd, "", `{"command":"CI=1 npx -y playwright test"}`, BrowserToolPlaywrightScript},
		{"npx --yes playwright", cmd, "", `{"command":"npx --yes playwright test"}`, BrowserToolPlaywrightScript},
		{"npx continued on the next line", cmd, "", "{\"command\":\"npx \\\\\\nplaywright test\"}", BrowserToolPlaywrightScript},
		{"continued after a word", cmd, "", "{\"command\":\"echo ok &&\\\\\\n  ao browser snapshot\"}", BrowserToolAO},
		{"heredoc body with quoted delimiter", cmd, "", "{\"command\": \"cat > README.md <<'EOF'\\nao browser snapshot\\nnpx playwright test\\nEOF\"}", ""},
		{"heredoc body with plain delimiter", cmd, "", "{\"command\": \"cat <<EOF > notes.txt\\nchromium --headless https://x\\nEOF\"}", ""},
		{"heredoc with tab-stripped delimiter", cmd, "", "{\"command\": \"cat <<-END\\n\\tao browser open x\\n\\tEND\"}", ""},
		{"command after a heredoc", cmd, "", "{\"command\": \"cat > f <<'EOF'\\nao browser snapshot\\nEOF\\nnpx playwright test\"}", "playwright_script"},
		{"here-string is not a heredoc", cmd, "", "{\"command\": \"grep x <<< \\\"hello\\\"\\nao browser snapshot\"}", "ao_browser"},
		{"<< inside quotes is not a heredoc", cmd, "", "{\"command\": \"echo \\\"a <<EOF\\\"\\nao browser snapshot\"}", "ao_browser"},
		{"playwright cli by path", cmd, "", `{"command":"./node_modules/.bin/playwright test"}`, BrowserToolPlaywrightScript},
		{"escaped chrome path", cmd, "", `{"command":"/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --headless https://x"}`, BrowserToolHeadlessChrome},
		{"chromium headless", cmd, "", `{"command":"chromium --headless=new --dump-dom https://x"}`, BrowserToolHeadlessChrome},
		{"not a tool", domain.ActivityKindReasoning, "mcp__playwright__browser_click", `{}`, ""},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if !json.Valid([]byte(test.detail)) {
				t.Fatalf("fixture detail is not valid JSON: %s", test.detail)
			}
			if got := strings.Join(BrowserToolUses(test.kind, test.summary, []byte(test.detail)), ","); got != test.want {
				t.Fatalf("got %q, want %q", got, test.want)
			}
		})
	}
}

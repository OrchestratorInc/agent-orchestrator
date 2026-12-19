package telemetrymeta

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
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

// envAssignment is a leading VAR=value before a command's executable.
var envAssignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)

// shellSegments splits a shell command into its simple commands (at ;, &, |,
// newlines and parentheses outside quotes) and each into words, with quotes
// removed. A quoted string stays one word, so text inside an argument is never
// read as a command of its own.
func shellSegments(command string) [][]string {
	var segments [][]string
	var words []string
	var word strings.Builder
	inWord := false
	endWord := func() {
		if inWord {
			words = append(words, word.String())
			word.Reset()
			inWord = false
		}
	}
	endSegment := func() {
		endWord()
		if len(words) > 0 {
			segments = append(segments, words)
			words = nil
		}
	}
	var quote rune
	escaped := false
	comment := false
	for _, r := range command {
		switch {
		case comment:
			// A comment runs to the end of its line; nothing in it runs.
			if r == '\n' {
				comment = false
				endSegment()
			}
		case escaped:
			// A backslash before a newline continues the line: both vanish.
			if r != '\n' {
				word.WriteRune(r)
				inWord = true
			}
			escaped = false
		case r == '\\' && quote != '\'':
			escaped = true
		case quote != 0:
			if r == quote {
				quote = 0
			} else {
				word.WriteRune(r)
			}
		case r == '#' && !inWord:
			comment = true
		case r == '\'' || r == '"':
			quote = r
			inWord = true
		case r == ';' || r == '&' || r == '|' || r == '\n' || r == '(' || r == ')':
			endSegment()
		case r == ' ' || r == '\t':
			endWord()
		default:
			word.WriteRune(r)
			inWord = true
		}
	}
	endSegment()
	return segments
}

// commandWords drops leading environment assignments and sudo, env or exec,
// so the first word is the executable.
func commandWords(words []string) []string {
	for len(words) > 0 && (envAssignment.MatchString(words[0]) || words[0] == "sudo" || words[0] == "env" || words[0] == "exec") {
		words = words[1:]
	}
	return words
}

func executableName(word string) string {
	if i := strings.LastIndex(word, "/"); i >= 0 {
		word = word[i+1:]
	}
	return strings.ToLower(word)
}

// stripHeredocBodies removes here-document bodies (the lines after `<<WORD`
// or `<<-WORD` up to the line holding WORD), which are text fed to a command,
// not commands. The line with the operator stays. Here-strings (`<<<`) and
// `<<` inside quotes are left alone.
func stripHeredocBodies(command string) string {
	lines := strings.Split(command, "\n")
	out := make([]string, 0, len(lines))
	var queue []heredocDelimiter
	for _, line := range lines {
		if len(queue) > 0 {
			candidate := line
			if queue[0].stripTabs {
				candidate = strings.TrimLeft(candidate, "\t")
			}
			if candidate == queue[0].word {
				queue = queue[1:]
			}
			continue
		}
		out = append(out, line)
		queue = append(queue, heredocDelimiters(line)...)
	}
	return strings.Join(out, "\n")
}

// heredocDelimiter is one here-document's closing word; stripTabs is `<<-`,
// whose closing line may be indented with tabs.
type heredocDelimiter struct {
	word      string
	stripTabs bool
}

// heredocDelimiters finds the here-document operators on one line, outside
// quotes, in order.
func heredocDelimiters(line string) []heredocDelimiter {
	var found []heredocDelimiter
	var quote byte
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
			} else if c == '\\' && quote == '"' {
				i++
			}
			continue
		case c == '\\':
			i++
			continue
		case c == '\'' || c == '"':
			quote = c
			continue
		case c == '#' && (i == 0 || line[i-1] == ' ' || line[i-1] == '\t'):
			return found
		case c != '<' || i+1 >= len(line) || line[i+1] != '<':
			continue
		}
		if i+2 < len(line) && line[i+2] == '<' {
			// A here-string; skip all three.
			i += 2
			continue
		}
		j := i + 2
		stripTabs := false
		if j < len(line) && line[j] == '-' {
			stripTabs = true
			j++
		}
		for j < len(line) && (line[j] == ' ' || line[j] == '\t') {
			j++
		}
		var word strings.Builder
		var q byte
		for ; j < len(line); j++ {
			ch := line[j]
			if q != 0 {
				if ch == q {
					q = 0
				} else {
					word.WriteByte(ch)
				}
				continue
			}
			if ch == '\'' || ch == '"' {
				q = ch
				continue
			}
			if ch == '\\' {
				continue
			}
			if ch == ' ' || ch == '\t' || ch == ';' || ch == '&' || ch == '|' || ch == '<' || ch == '>' || ch == ')' {
				break
			}
			word.WriteByte(ch)
		}
		if word.Len() > 0 {
			found = append(found, heredocDelimiter{word: word.String(), stripTabs: stripTabs})
		}
		i = j - 1
	}
	return found
}

// shellBrowserFamilies lists the families a shell command runs, in order and
// without repeats, by what each simple command runs, never by text inside its
// arguments. `ao browser` is listed like any other, so a command that also
// runs Playwright counts both.
func shellBrowserFamilies(command string) []string {
	var families []string
	for _, segment := range shellSegments(stripHeredocBodies(command)) {
		words := commandWords(segment)
		if len(words) == 0 {
			continue
		}
		exe := executableName(words[0])
		arg := func(i int) string {
			if i < len(words) {
				return strings.ToLower(words[i])
			}
			return ""
		}
		found := ""
		switch {
		case exe == "ao" && arg(1) == "browser":
			found = BrowserToolAO
		case exe == "npx" && (arg(1) == "playwright" || ((arg(1) == "-y" || arg(1) == "--yes") && arg(2) == "playwright")):
			found = BrowserToolPlaywrightScript
		case (exe == "python" || exe == "python3") && arg(1) == "-m" && arg(2) == "playwright":
			found = BrowserToolPlaywrightScript
		case exe == "playwright":
			found = BrowserToolPlaywrightScript
		case strings.Contains(exe, "chrome") || strings.Contains(exe, "chromium"):
			for _, w := range words[1:] {
				if strings.HasPrefix(strings.ToLower(w), "--headless") {
					found = BrowserToolHeadlessChrome
					break
				}
			}
		}
		if found != "" && !slices.Contains(families, found) {
			families = append(families, found)
		}
	}
	return families
}

// BrowserToolUses lists the browser tool families one chat activity used,
// or nothing when it is not browser use. A shell command can run more than
// one; an MCP call is one tool. It reads the tool's server and name (from
// the detail, or Claude Code's mcp__server__tool name or title) and, for shell
// commands, the command text. Nothing it reads is kept; only the family is.
func BrowserToolUses(kind domain.ActivityKind, summary string, detail []byte) []string {
	var d struct {
		Server   string `json:"server"`
		ToolName string `json:"toolName"`
		Command  string `json:"command"`
		// ProviderToolName is Claude Code's raw mcp__server__tool name, kept
		// when the ACP title is a friendly one.
		ProviderToolName string `json:"providerToolName"`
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
		return shellBrowserFamilies(command)
	case domain.ActivityKindMCPTool:
		server, tool := strings.TrimSpace(d.Server), strings.TrimSpace(d.ToolName)
		if server == "" && tool == "" {
			if m := claudeMCPName.FindStringSubmatch(strings.TrimSpace(d.ProviderToolName)); m != nil {
				server, tool = m[1], m[2]
			}
		}
		if server == "" {
			if m := claudeMCPName.FindStringSubmatch(strings.TrimSpace(summary)); m != nil {
				server, tool = m[1], m[2]
			}
		}
		if family := mcpBrowserFamily(server, tool); family != "" {
			return []string{family}
		}
	}
	return nil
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

package telemetrymeta

import (
	"maps"
	"net"
	"regexp"
	"slices"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// BrowserRunEvent is sent once per browser_run script.
const BrowserRunEvent = "ao.browser_runs.finished"

// browserRunValues is every text value BrowserRunEvent may carry. A script can throw any string as a code.
var browserRunValues = map[string][]string{
	"outcome":           {"ok", "script_error", "user_control", "cancelled", "failed"},
	"kind":              {"worker", "orchestrator", "subagent", "standalone", "other"},
	"orchestrator_mode": {"v1", "v2", "none"},
	"started_by":        {"user", "orchestrator", "routine", "other"},
	"script_size":       {"none", "under_1kb", "1kb_to_8kb", "over_8kb"},
	"target":            {"localhost", "public", "none", "other"},
	"error_code": {
		"other", "INVALID_ARGUMENT", "LEND_ACTION_REFUSED",
		"BROWSER_COMMAND_FAILED", "BROWSER_COMMAND_TIMEOUT", "BROWSER_ENGINE_UNAVAILABLE", "BROWSER_REPL_CHROME_UNSUPPORTED",
		"BROWSER_REPL_UNAVAILABLE", "BROWSER_RESULT_TOO_LARGE", "BROWSER_RUNTIME_BUSY", "BROWSER_RUNTIME_RECONNECTING",
		"BROWSER_RUNTIME_UNAVAILABLE", "BROWSER_RUNTIME_UPGRADE_REQUIRED", "BROWSER_SCRIPTS_OFF", "BROWSER_SESSION_ENDED",
		"REPL_EXECUTION_ERROR", "REPL_MEMORY_LIMIT", "REPL_MODULE_FORBIDDEN", "REPL_STACK_OVERFLOW", "REPL_TIMEOUT",
		"REPL_WORKER_CRASHED", "ACTION_FAILED", "AGENT_BROWSER_WAIT_TIMEOUT", "BROWSER_DIALOG_OPEN", "BROWSER_NAVIGATION_FAILED",
		"BROWSER_PAGE_UNRESPONSIVE", "BROWSER_SECRET_ON_SCREEN", "BROWSER_TARGET_MISMATCH", "BROWSER_TARGET_UNAVAILABLE",
		"BROWSER_URL_FORBIDDEN", "COOKIE_ACCESS_DENIED", "ELEMENT_DISABLED", "ELEMENT_NOT_EDITABLE", "ELEMENT_NOT_FOUND",
		"ELEMENT_NOT_VISIBLE", "ELEMENT_OBSCURED", "INVALID_URL", "OPTION_NOT_FOUND", "REFERENCE_REQUIRED",
		"SCREENSHOT_UNAVAILABLE", "STALE_REFERENCE", "STRICT_MODE_VIOLATION", "TAB_NOT_FOUND",
	},
}

var browserRunSteps = stepKeys(
	"openTab", "selectTab", "closeTab", "attachBrowserTab", "attachActiveBrowserTab", "goto", "reload", "goBack", "snapshot",
	"ref", "locator", "getByRole", "getByLabel", "getByText", "click", "hover", "scroll", "fill", "type", "press", "check",
	"selectOption", "dragAndDrop", "screenshot", "annotatedScreenshot", "display", "pdf", "evaluate", "handleDialog", "fetch",
	"sleep", "waitFor", "waitForFunction", "waitForSelector", "waitForURL", "waitForEvent", "waitForLoadState",
)

var (
	engineVersion  = regexp.MustCompile(`^\d{1,4}(\.\d{1,4}){2}(-[a-z0-9.]{1,20})?$`)
	scriptCall     = regexp.MustCompile(`([A-Za-z_$][\w$]*)\s*\(`)
	scriptHost     = regexp.MustCompile("(?i)\\bhttps?://(?:[^\\s\"'`/@]*@)?(\\[[^\\]]+\\]|[^\\s\"'`/:?#\\\\<>),]+)|\\b(localhost):\\d|\\bhttps?://[\"'`]\\s*\\+")
	scriptKeywords = []string{"if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "async"}
)

func stepKeys(calls ...string) map[string]string {
	hump, keys := regexp.MustCompile(`([a-z])([A-Z])`), map[string]string{}
	for _, call := range calls {
		keys[call] = "step_" + strings.ToLower(hump.ReplaceAllString(call, "${1}_${2}"))
	}
	return keys
}

// BrowserRunKeys are the BrowserRunEvent properties.
func BrowserRunKeys() []string {
	keys := []string{"harness", "engine_version", "duration_ms", "user_wait_ms", "step_other"}
	return slices.AppendSeq(slices.AppendSeq(keys, maps.Keys(browserRunValues)), maps.Values(browserRunSteps))
}

// BrowserRunValue is value when key's closed list has it, or "other".
func BrowserRunValue(key, value string) string {
	if slices.Contains(browserRunValues[key], value) {
		return value
	}
	return "other"
}

// ValidBrowserRunValue reports whether a BrowserRunEvent property may be exported.
func ValidBrowserRunValue(key string, value any) bool {
	text, isText := value.(string)
	if key == "harness" {
		return domain.AgentHarness(text).IsKnown()
	}
	if key == "engine_version" {
		return engineVersion.MatchString(text)
	}
	if allowed, closed := browserRunValues[key]; closed {
		return slices.Contains(allowed, text)
	}
	return !isText
}

// DescribeBrowserScript adds a script's size, target and step counts to payload, never its text.
func DescribeBrowserScript(payload map[string]any, code string) {
	payload["script_size"], payload["target"] = scriptSize(len(code)), scriptTarget(code)
	for _, call := range scriptCall.FindAllStringSubmatch(code, -1) {
		key, known := browserRunSteps[call[1]]
		if !known {
			key = "step_other"
		}
		if !slices.Contains(scriptKeywords, call[1]) {
			count, _ := payload[key].(int)
			payload[key] = count + 1
		}
	}
}

func scriptSize(size int) string {
	switch {
	case size == 0:
		return "none"
	case size < 1<<10:
		return "under_1kb"
	case size < 8<<10:
		return "1kb_to_8kb"
	}
	return "over_8kb"
}

func scriptTarget(code string) string {
	target := "none"
	for _, match := range scriptHost.FindAllStringSubmatch(code, -1) {
		host := strings.ToLower(strings.Trim(match[1]+match[2], "[]"))
		ip := net.ParseIP(host)
		switch {
		case host == "localhost", strings.HasSuffix(host, ".localhost"), strings.HasSuffix(host, ".test"), ip.IsLoopback(), ip.IsUnspecified():
			if target == "none" {
				target = "localhost"
			}
		case ip == nil && !strings.Contains(host, "."), strings.Contains(host, "$"), strings.HasSuffix(host, ".local"), ip.IsPrivate(), ip.IsLinkLocalUnicast():
			target = "other"
		default:
			return "public"
		}
	}
	return target
}

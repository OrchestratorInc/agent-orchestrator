package browser

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// UsageRecorder keeps local counts of browser commands and runs for the
// ao.usage.browser_runs summary. Counter names come only from this file.
type UsageRecorder interface {
	RecordUsageBrowserCounts(ctx context.Context, session domain.SessionID, mode string, counters map[string]int64) error
}

// UseUsageRecorder installs the local counter store. Nil records nothing.
func (s *Service) UseUsageRecorder(r UsageRecorder) {
	s.usage = r
}

// Usage modes: a browser_run script, or any other single browser command.
const (
	usageModeRun     = "run"
	usageModeCommand = "command"
)

// Browser request entries. The MCP server marks its requests; everything
// else is the CLI.
const (
	EntryMCP = "mcp"
	EntryCLI = "cli"
)

type entryKey struct{}

// WithEntry records which client asked for a browser command.
func WithEntry(ctx context.Context, entry string) context.Context {
	return context.WithValue(ctx, entryKey{}, entry)
}

func entryFromContext(ctx context.Context) string {
	if entry, _ := ctx.Value(entryKey{}).(string); entry == EntryMCP {
		return EntryMCP
	}
	return EntryCLI
}

// usageErrorGroups maps each known error code to the group it is counted
// under. Any other code counts as error_other, so a new or unexpected code
// never leaves the machine.
var usageErrorGroups = map[string]string{
	"BROWSER_ENGINE_UNAVAILABLE": "error_engine_unavailable",

	"REPL_TIMEOUT":               "error_timeout",
	"ReplTimeoutError":           "error_timeout",
	"AGENT_BROWSER_WAIT_TIMEOUT": "error_timeout",
	"AGENT_BROWSER_TIMEOUT":      "error_timeout",
	"SCREENSHOT_TIMEOUT":         "error_timeout",
	"BROWSER_COMMAND_TIMEOUT":    "error_timeout",

	"REPL_EXECUTION_ERROR":  "error_script",
	"ReplSandboxError":      "error_script",
	"REPL_MODULE_FORBIDDEN": "error_script",
	"REPL_STACK_OVERFLOW":   "error_script",
	"REPL_MEMORY_LIMIT":     "error_script",

	"REPL_WORKER_CRASHED":    "error_sandbox",
	"REPL_WORKER_TERMINATED": "error_sandbox",
	"REPL_DISPOSED":          "error_sandbox",
	"REPL_RESET":             "error_sandbox",

	"APPROVAL_DENIED":       "error_approval_denied",
	"BROWSER_ACTION_DENIED": "error_approval_denied",
	"APPROVAL_TIMEOUT":      "error_approval_timeout",

	"ELEMENT_NOT_FOUND":    "error_element",
	"ELEMENT_NOT_VISIBLE":  "error_element",
	"ELEMENT_DISABLED":     "error_element",
	"ELEMENT_NOT_EDITABLE": "error_element",
	"ELEMENT_OBSCURED":     "error_element",
	"STALE_REFERENCE":      "error_element",
	"REFERENCE_REQUIRED":   "error_element",

	"BROWSER_NAVIGATION_FAILED": "error_navigation",
	"BROWSER_URL_FORBIDDEN":     "error_navigation",
	"INVALID_URL":               "error_navigation",

	"BROWSER_TARGET_UNAVAILABLE":       "error_target",
	"BROWSER_TARGET_MISMATCH":          "error_target",
	"BROWSER_RUNTIME_UNAVAILABLE":      "error_target",
	"BROWSER_RUNTIME_RECONNECTING":     "error_target",
	"BROWSER_RUNTIME_UPGRADE_REQUIRED": "error_target",
	"BROWSER_REPL_CHROME_UNSUPPORTED":  "error_target",
	"BROWSER_REPL_UNAVAILABLE":         "error_target",

	"BROWSER_SECRET_FIELD_LOCKED": "error_secret",
	"BROWSER_SECRET_ON_SCREEN":    "error_secret",

	"BROWSER_COMMAND_CANCELED": "error_cancelled",

	"INVALID_ARGUMENT": "error_invalid_argument",
}

// UsageCounterNames lists every counter the service records, so the daemon
// and the telemetry allowlist can share one closed list.
func UsageCounterNames() []string {
	names := []string{
		"runs", "ok", "failed", "cancelled", "entry_mcp", "entry_cli",
		"duration_lt_1s", "duration_lt_5s", "duration_lt_30s", "duration_lt_2m", "duration_ge_2m",
		"truncated", "images", "error_other",
		"checks_dom", "checks_dialog", "checks_script", "checks_vault", "prompts",
		"approvals_allow_once", "approvals_allow_site", "approvals_denied", "approvals_timeout", "approvals_cancelled", "approvals_site_allowed",
	}
	names = append(names, "calls_total", "failed_calls_total")
	for _, group := range usageCallGroupNames {
		names = append(names, "calls_"+group, "failed_"+group)
	}
	seen := map[string]bool{}
	for _, group := range usageErrorGroups {
		if !seen[group] {
			seen[group] = true
			names = append(names, group)
		}
	}
	return names
}

// usageCallGroups maps engine API method names (from a run's stats) to the
// group they are counted under. Any other method counts as other.
var usageCallGroups = map[string]string{
	"page.goto": "navigate", "page.goBack": "navigate", "page.goForward": "navigate", "page.reload": "navigate",

	"locator.click": "click", "locator.dblclick": "click", "locator.tap": "click",
	"mouse.click": "click", "mouse.dblclick": "click", "click": "click", "dblclick": "click", "tap": "click",

	"locator.fill": "type", "locator.type": "type", "keyboard.type": "type", "keyboard.insertText": "type",
	"fill": "type", "type": "type",

	"locator.press": "press", "keyboard.press": "press", "press": "press",

	"page.evaluate": "evaluate", "page.evaluateInFrame": "evaluate", "frame.evaluate": "evaluate",
	"locator.evaluate": "evaluate", "locator.evaluateAll": "evaluate", "evaluate": "evaluate",

	"page.setViewportSize": "emulate", "page.emulate": "emulate", "page.emulateMedia": "emulate",

	"page.screenshot": "screenshot", "page.annotatedScreenshot": "screenshot", "locator.screenshot": "screenshot",

	"snapshot": "snapshot",

	"page.waitForSelector": "wait", "page.waitForURL": "wait", "page.waitForLoadState": "wait",
	"page.waitForFunction": "wait", "locator.waitFor": "wait",

	"page.pdf": "pdf",

	"tab.open": "tab", "tab.close": "tab", "tab.select": "tab", "tab.list": "tab",
	"tab.listBrowserTabs": "tab", "tab.attachBrowserTab": "tab", "tab.attachActiveBrowserTab": "tab",

	"vault.login": "vault", "vault.fillSecret": "vault",
}

// usageCallGroupNames is every call group, plus other.
var usageCallGroupNames = []string{
	"navigate", "click", "type", "press", "evaluate", "emulate", "screenshot",
	"snapshot", "wait", "pdf", "tab", "vault", "other",
}

func usageCallGroup(method string) string {
	if group, ok := usageCallGroups[method]; ok {
		return group
	}
	return "other"
}

// addRunStats folds a run's per-method call counts into grouped counters.
// Bad or negative values are ignored.
func addRunStats(counters map[string]int64, raw interface{}) {
	stats, _ := raw.(map[string]interface{})
	for _, part := range []struct{ field, prefix, total string }{
		{"calls", "calls_", "calls_total"},
		{"failedCalls", "failed_", "failed_calls_total"},
	} {
		byMethod, _ := stats[part.field].(map[string]interface{})
		for method, value := range byMethod {
			n, ok := value.(float64)
			if !ok || n < 0 || n > 1e9 {
				continue
			}
			counters[part.prefix+usageCallGroup(method)] += int64(n)
			counters[part.total] += int64(n)
		}
	}
}

func usageErrorGroup(code string) string {
	if group, ok := usageErrorGroups[code]; ok {
		return group
	}
	return "error_other"
}

func usageDurationBucket(d time.Duration) string {
	switch {
	case d < time.Second:
		return "duration_lt_1s"
	case d < 5*time.Second:
		return "duration_lt_5s"
	case d < 30*time.Second:
		return "duration_lt_30s"
	case d < 2*time.Minute:
		return "duration_lt_2m"
	default:
		return "duration_ge_2m"
	}
}

// usageErrorCode reads the code of a failed command, or of a run whose script
// failed (ok false in the result).
func usageErrorCode(result browserruntime.Result, err error) (string, bool) {
	if err != nil {
		var commandErr browserruntime.CommandError
		var apiErr *apierr.Error
		switch {
		case errors.As(err, &commandErr):
			return commandErr.Code, true
		case errors.As(err, &apiErr):
			return apiErr.Code, true
		case errors.Is(err, browserruntime.ErrReconnecting):
			return "BROWSER_RUNTIME_RECONNECTING", true
		case errors.Is(err, browserruntime.ErrUnavailable):
			return "BROWSER_RUNTIME_UNAVAILABLE", true
		case errors.Is(err, context.DeadlineExceeded):
			return "BROWSER_COMMAND_TIMEOUT", true
		}
		return "", true
	}
	value, _ := result.Value.(map[string]interface{})
	if ok, present := value["ok"].(bool); present && !ok {
		errValue, _ := value["error"].(map[string]interface{})
		code, _ := errValue["code"].(string)
		if code == "" {
			code, _ = errValue["name"].(string)
		}
		return code, true
	}
	return "", false
}

// recordUsage counts one finished Execute call. It never fails the command.
func (s *Service) recordUsage(ctx context.Context, sessionID domain.SessionID, action string, started time.Time, result browserruntime.Result, err error) {
	if s.usage == nil || sessionID == "" {
		return
	}
	mode := usageModeCommand
	if action == "run" {
		mode = usageModeRun
	}
	counters := map[string]int64{
		"runs":                                   1,
		"entry_" + entryFromContext(ctx):         1,
		usageDurationBucket(time.Since(started)): 1,
	}
	cancelled := errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled)
	code, failed := usageErrorCode(result, err)
	switch {
	case cancelled:
		counters["cancelled"] = 1
	case failed:
		counters["failed"] = 1
		counters[usageErrorGroup(code)] = 1
	default:
		counters["ok"] = 1
	}
	if mode == usageModeRun && err == nil {
		value, _ := result.Value.(map[string]interface{})
		if truncated, _ := value["truncated"].(bool); truncated {
			counters["truncated"] = 1
		}
		if images, _ := value["images"].([]interface{}); len(images) > 0 {
			counters["images"] = int64(len(images))
		}
		addRunStats(counters, value["stats"])
	}
	s.writeUsage(sessionID, mode, counters)
}

// recordApprovalCheck counts one approval check made from inside a run.
func (s *Service) recordApprovalCheck(sessionID domain.SessionID, category string) {
	if s.usage == nil || sessionID == "" {
		return
	}
	switch category = strings.ToLower(strings.TrimSpace(category)); category {
	case "dom", "dialog", "script", "vault":
		s.writeUsage(sessionID, usageModeRun, map[string]int64{"checks_" + category: 1})
	}
}

// requestRunApproval asks the user about a step inside a run and counts the
// decision.
func (s *Service) requestRunApproval(ctx context.Context, req approval.Request) (approval.Outcome, error) {
	outcome, err := s.approvals.Request(ctx, req)
	if s.usage == nil || req.SessionID == "" || err != nil {
		return outcome, err
	}
	counters := map[string]int64{"prompts": 1}
	switch outcome.Decision {
	case approval.DecisionAllowOnce:
		counters["approvals_allow_once"] = 1
	case approval.DecisionAllowSite:
		counters["approvals_allow_site"] = 1
	case approval.DecisionSiteAllowed:
		counters["approvals_site_allowed"] = 1
	case approval.DecisionDeny:
		counters["approvals_denied"] = 1
	case approval.DecisionTimeout:
		counters["approvals_timeout"] = 1
	case approval.DecisionCancelled:
		counters["approvals_cancelled"] = 1
	}
	s.writeUsage(domain.SessionID(req.SessionID), usageModeRun, counters)
	return outcome, err
}

// stripRunStats removes the engine's call counts from a run result, so they
// reach usage counts only and never the agent's output.
func stripRunStats(result browserruntime.Result) {
	if value, ok := result.Value.(map[string]interface{}); ok {
		delete(value, "stats")
	}
}

func (s *Service) writeUsage(sessionID domain.SessionID, mode string, counters map[string]int64) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := s.usage.RecordUsageBrowserCounts(ctx, sessionID, mode, counters); err != nil && s.log != nil {
		s.log.Debug("record browser usage", "error", err)
	}
}

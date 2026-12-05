package telemetrymeta

import (
	"math"
	"regexp"
	"strings"
)

// The CLI's Orchestrator Cloud usage events. They count how many people use
// cloud from the CLI and for what; they never carry a command's arguments,
// prompts, names, paths, repositories, branches, emails or error text. The
// CLI sends them through the local daemon when one runs, else straight to
// PostHog; both paths keep only what SanitizeCLICloudEvent allows.
const (
	CLICloudCommandEvent        = "ao.cli.cloud_command"
	CLICloudSessionCreatedEvent = "ao.cli.cloud_session_created"
	CLILoginEvent               = "ao.cli.login"
	// CLIOACCommandEvent counts the orchestrator file commands (ao init,
	// validate, export, plan, up and run): counts and codes, never the
	// file's contents, names, prompts or paths.
	CLIOACCommandEvent = "ao.cli.oac_command"
)

// CLICloudEventNames lists the CLI's usage events.
var CLICloudEventNames = []string{CLICloudCommandEvent, CLICloudSessionCreatedEvent, CLILoginEvent, CLIOACCommandEvent}

var (
	cliCommandPattern  = regexp.MustCompile(`^[a-z][a-z-]{0,23}( [a-z][a-z-]{0,23}){0,3}$`)
	cliErrorCode       = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)
	cliVersionPattern  = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`)
	cliPlatformPattern = regexp.MustCompile(`^[a-z0-9]{1,16}$`)
	cliHarnessPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	// A distinct id is a WorkOS user id, a hashed service key id, or an
	// install id; nothing else may name the person.
	cliDistinctIDPattern = regexp.MustCompile(`^(user_[A-Za-z0-9]{1,60}|svckey_[0-9a-f]{16}|ins_[0-9a-f-]{36})$`)
	cliOrgIDPattern      = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

var cliCloudEnums = map[string]map[string]bool{
	"outcome":        set("ok", "failed", "needs_user", "usage_error"),
	"auth_kind":      set("workos", "cli_token", "service_key", "none"),
	"client_context": set("interactive", "ci", "agent", "script"),
	"org_kind":       set("personal", "team", "enterprise", "unknown"),
	"kind":           set("worker", "orchestrator"),
	"interface":      set("tui", "chat", "unknown"),
	"entry":          set("cloud_session_create", "cloud_agent_spawn", "spawn_cloud", "task_cloud"),
	"method":         set("device", "service_key"),
	"on":             set("cloud", "local"),
}

var cliCloudKeys = map[string][]string{
	CLICloudCommandEvent:        {"command", "outcome", "error_code", "duration_ms", "auth_kind", "client_context", "org_kind", "client_version", "os", "arch"},
	CLICloudSessionCreatedEvent: {"kind", "harness", "interface", "entry", "client_context", "auth_kind", "client_version", "os", "arch"},
	CLILoginEvent:               {"method", "outcome", "error_code", "auth_kind", "client_context", "client_version", "os", "arch"},
	CLIOACCommandEvent:          {"command", "outcome", "error_code", "projects", "automations", "recipes", "items", "on", "duration_ms", "auth_kind", "client_context", "client_version", "os", "arch"},
}

// cliNumericKeys are the whole-number properties, each below its bound.
var cliNumericKeys = map[string]int64{
	"duration_ms": 7 * 24 * 3600 * 1000,
	"projects":    100_000,
	"automations": 100_000,
	"recipes":     100_000,
	"items":       100_000,
}

// oacCommands are the commands ao.cli.oac_command names.
var oacCommands = set("init", "validate", "export", "plan", "up", "run", "run_status", "run_resume", "run_cancel", "run_usage")

func set(values ...string) map[string]bool {
	m := make(map[string]bool, len(values))
	for _, v := range values {
		m[v] = true
	}
	return m
}

// IsCLICloudEvent reports whether name is one of the CLI's cloud events.
func IsCLICloudEvent(name string) bool {
	_, ok := cliCloudKeys[name]
	return ok
}

// CLICloudEventKeys lists the properties an event may carry.
func CLICloudEventKeys(name string) []string { return cliCloudKeys[name] }

// SanitizeCLICloudEvent keeps only the allowed properties of a CLI cloud event
// whose values fit their closed vocabulary or shape, and drops the rest.
func SanitizeCLICloudEvent(name string, props map[string]any) map[string]any {
	keys, ok := cliCloudKeys[name]
	if !ok {
		return nil
	}
	out := make(map[string]any, len(keys))
	for _, key := range keys {
		value, present := props[key]
		if !present {
			continue
		}
		if limit, numeric := cliNumericKeys[key]; numeric {
			if n, ok := wholeNumber(value); ok && n >= 0 && n < limit {
				out[key] = n
			}
			continue
		}
		text, isText := value.(string)
		if !isText {
			continue
		}
		text = strings.TrimSpace(text)
		if name == CLIOACCommandEvent && key == "command" {
			if oacCommands[text] {
				out[key] = text
			}
			continue
		}
		if validCLICloudValue(key, text) {
			out[key] = text
		}
	}
	return out
}

func validCLICloudValue(key, text string) bool {
	if enum, ok := cliCloudEnums[key]; ok {
		return enum[text]
	}
	switch key {
	case "command":
		return len(text) <= 64 && cliCommandPattern.MatchString(text)
	case "error_code":
		return cliErrorCode.MatchString(text)
	case "client_version":
		return cliVersionPattern.MatchString(text)
	case "os", "arch":
		return cliPlatformPattern.MatchString(text)
	case "harness":
		return cliHarnessPattern.MatchString(text)
	}
	return false
}

func wholeNumber(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n != math.Trunc(n) {
			return 0, false
		}
		return int64(n), true
	}
	return 0, false
}

// ValidCLIDistinctID reports a distinct id the CLI may send: a WorkOS user id
// (user_...), a hashed service key id (svckey_<16 hex>) or an install id.
func ValidCLIDistinctID(id string) bool { return cliDistinctIDPattern.MatchString(id) }

// ValidCLIOrgID reports an organization id (a UUID) the CLI may name as the
// event's PostHog group.
func ValidCLIOrgID(id string) bool { return cliOrgIDPattern.MatchString(id) }

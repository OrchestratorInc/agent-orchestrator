package claudeacp

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// claudeManagedSettingsDirs are where Claude Code reads file-based managed
// policy: managed-settings.json, then the managed-settings.d drop-ins.
var claudeManagedSettingsDirs = func() []string {
	switch runtime.GOOS {
	case "darwin":
		return []string{"/Library/Application Support/ClaudeCode"}
	case "windows":
		return []string{`C:\Program Files\ClaudeCode`, `C:\ProgramData\ClaudeCode`}
	default:
		return []string{"/etc/claude-code"}
	}
}

// claudeSettings holds the settings idle compaction depends on, resolved the
// way Claude Code resolves them. Managed policy delivered by MDM, the Windows
// registry or Anthropic's servers is not read here.
type claudeSettings struct {
	IdleCompaction     *bool
	AutoCompactEnabled *bool
	Env                map[string]string
}

// readClaudeSettings merges Claude Code's settings files, lowest precedence
// first: user, project, local, then managed policy. A value of the wrong type
// is skipped, as Claude Code skips it. autoCompactEnabled left unset falls back
// to the global config, where older Claude Code versions saved /config's
// toggle.
func readClaudeSettings(configDir, workspace string, env func(string) string) claudeSettings {
	var paths []string
	user := ""
	if configDir != "" {
		user = filepath.Join(configDir, "settings.json")
		paths = append(paths, user)
	}
	if workspace != "" {
		project := filepath.Join(workspace, ".claude", "settings.json")
		// Run from the home folder, the project file is the user file.
		if !sameFile(project, user) {
			paths = append(paths, project)
		}
		paths = append(paths, filepath.Join(workspace, ".claude", "settings.local.json"))
	}
	for _, dir := range claudeManagedSettingsDirs() {
		paths = append(paths, filepath.Join(dir, "managed-settings.json"))
		entries, err := os.ReadDir(filepath.Join(dir, "managed-settings.d"))
		if err != nil {
			continue
		}
		var dropIns []string
		for _, entry := range entries {
			name := entry.Name()
			if !entry.IsDir() && strings.HasSuffix(name, ".json") && !strings.HasPrefix(name, ".") {
				dropIns = append(dropIns, filepath.Join(dir, "managed-settings.d", name))
			}
		}
		slices.Sort(dropIns)
		paths = append(paths, dropIns...)
	}
	merged := claudeSettings{Env: map[string]string{}}
	for _, path := range paths {
		fields := readSettingsFile(path)
		decodeBool(fields["idleCompaction"], &merged.IdleCompaction)
		decodeBool(fields["autoCompactEnabled"], &merged.AutoCompactEnabled)
		var fileEnv map[string]any
		if json.Unmarshal(fields["env"], &fileEnv) == nil {
			for key, value := range fileEnv {
				switch typed := value.(type) {
				case string:
					merged.Env[key] = typed
				case float64, bool:
					merged.Env[key] = fmt.Sprint(typed)
				}
			}
		}
	}
	if merged.AutoCompactEnabled == nil {
		merged.AutoCompactEnabled = globalConfigAutoCompact(configDir, env)
	}
	return merged
}

func readSettingsFile(path string) map[string]json.RawMessage {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return nil
	}
	return fields
}

func decodeBool(raw json.RawMessage, into **bool) {
	var value bool
	if raw != nil && json.Unmarshal(raw, &value) == nil {
		*into = &value
	}
}

// globalConfigAutoCompact reads a turned-off autoCompactEnabled from Claude
// Code's global config: .claude.json in CLAUDE_CONFIG_DIR or the home folder,
// or the older .config.json in the config folder. Only a value other than the
// default counts there.
func globalConfigAutoCompact(configDir string, env func(string) string) *bool {
	base := strings.TrimSpace(env("CLAUDE_CONFIG_DIR"))
	if base == "" {
		base, _ = os.UserHomeDir()
	}
	for _, path := range []string{filepath.Join(base, ".claude.json"), filepath.Join(configDir, ".config.json")} {
		fields := readSettingsFile(path)
		if fields == nil {
			continue
		}
		var enabled *bool
		decodeBool(fields["autoCompactEnabled"], &enabled)
		if enabled != nil && !*enabled {
			return enabled
		}
		return nil
	}
	return nil
}

func sameFile(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	infoA, errA := os.Stat(a)
	infoB, errB := os.Stat(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return os.SameFile(infoA, infoB)
}

// claudeEnvLookup is the environment the Claude process starts with: the
// session's launch env over the daemon's.
func claudeEnvLookup(launch map[string]string, getenv func(string) string) func(string) string {
	return func(name string) string {
		if value, ok := launch[name]; ok {
			return value
		}
		return getenv(name)
	}
}

// idleCompaction applies the user's switches and threshold to the installed
// Claude Code's rule. Claude Code applies the settings env block over the
// environment it starts with, so that block wins.
func (s claudeSettings) idleCompaction(rule claudeIdleRule, launch map[string]string, getenv func(string) string) *ports.IdleCompactionRule {
	startEnv := claudeEnvLookup(launch, getenv)
	lookup := func(name string) string {
		if value, ok := s.Env[name]; ok {
			return value
		}
		return startEnv(name)
	}
	result := &ports.IdleCompactionRule{
		ManualCompactionOff:     envTruthy(lookup("DISABLE_COMPACT")),
		MinTokens:               rule.DefaultMinTokens,
		CacheTTL:                rule.CacheTTL,
		FireAt:                  rule.FireAt,
		Lapse:                   rule.Lapse,
		WarningUtilizationBelow: rule.WarningUtilizationBelow,
	}
	switch {
	case result.ManualCompactionOff:
		result.Off = "DISABLE_COMPACT"
	case envTruthy(lookup("DISABLE_AUTO_COMPACT")):
		result.Off = "DISABLE_AUTO_COMPACT"
	case s.AutoCompactEnabled != nil && !*s.AutoCompactEnabled:
		result.Off = "autoCompactEnabled setting"
	case s.IdleCompaction != nil && !*s.IdleCompaction:
		result.Off = "idleCompaction setting"
	}
	if minTokens, ok := claudeEnvInt(lookup("CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS")); ok {
		result.MinTokens = minTokens
	}
	result.MinTokens = max(result.MinTokens, rule.MinTokensFloor)
	return result
}

// envTruthy matches the values Claude Code reads as on for its env flags.
func envTruthy(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

var (
	envIntPlain    = regexp.MustCompile(`^[+-]?\d+$`)
	envIntExponent = regexp.MustCompile(`^[+-]?(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+$`)
	envIntGrouped  = regexp.MustCompile(`^[+-]?\d{1,3}([_,\x{00A0}\x{202F} ])\d{3}(?:[_,\x{00A0}\x{202F} ]\d{3})*$`)
	envIntGroups   = regexp.MustCompile(`[_,\x{00A0}\x{202F} ]`)
)

// claudeEnvInt parses a whole positive integer the way Claude Code parses
// CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: digits, an integral exponent such as
// 2e5, or thousands grouped by one separator such as 200_000.
func claudeEnvInt(raw string) (int64, bool) {
	text := strings.TrimSpace(raw)
	var value float64
	switch {
	case text == "" || len(text) > 32 && !envIntPlain.MatchString(text):
		return 0, false
	case envIntPlain.MatchString(text):
		parsed, err := strconv.ParseFloat(text, 64)
		if err != nil {
			return 0, false
		}
		value = parsed
	case envIntExponent.MatchString(text):
		parsed, err := strconv.ParseFloat(text, 64)
		if err != nil || parsed != math.Trunc(parsed) {
			return 0, false
		}
		value = parsed
	case envIntGrouped.MatchString(text) && sameSeparator(text):
		parsed, err := strconv.ParseFloat(envIntGroups.ReplaceAllString(text, ""), 64)
		if err != nil {
			return 0, false
		}
		value = parsed
	default:
		return 0, false
	}
	if math.IsInf(value, 0) || value < 1 {
		return 0, false
	}
	return int64(min(value, math.MaxInt64/2)), true
}

// sameSeparator reports whether every group separator matches the first, as
// Claude Code's pattern requires.
func sameSeparator(text string) bool {
	separators := envIntGroups.FindAllString(text, -1)
	for _, separator := range separators {
		if separator != separators[0] {
			return false
		}
	}
	return true
}

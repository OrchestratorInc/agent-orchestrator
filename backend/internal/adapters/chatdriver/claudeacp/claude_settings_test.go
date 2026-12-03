package claudeacp

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeJSON(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// installedRule stands for what readClaudeIdleRule read from an executable.
var installedRule = claudeIdleRule{
	DefaultMinTokens: 200_000, MinTokensFloor: 100_000, CacheTTL: time.Hour,
	FireAt: 0.9, Lapse: time.Minute, WarningUtilizationBelow: 0.7,
}

func settingsHarness(t *testing.T) (config, workspace, managed string, env map[string]string) {
	t.Helper()
	config, workspace, managed = t.TempDir(), t.TempDir(), t.TempDir()
	previous := claudeManagedSettingsDirs
	claudeManagedSettingsDirs = func() []string { return []string{managed} }
	t.Cleanup(func() { claudeManagedSettingsDirs = previous })
	// The global config sits in CLAUDE_CONFIG_DIR when it is set.
	env = map[string]string{"CLAUDE_CONFIG_DIR": config}
	return config, workspace, managed, env
}

func offReason(config, workspace string, env map[string]string) string {
	settings := readClaudeSettings(config, workspace, func(name string) string { return env[name] })
	return settings.idleCompaction(installedRule, env, func(string) string { return "" }).Off
}

func TestClaudeSettingsFollowClaudePrecedence(t *testing.T) {
	config, workspace, managed, env := settingsHarness(t)
	if off := offReason(config, workspace, env); off != "" {
		t.Fatalf("no settings: off = %q, want on", off)
	}
	writeJSON(t, filepath.Join(config, "settings.json"), `{"idleCompaction":false}`)
	if off := offReason(config, workspace, env); off != "idleCompaction setting" {
		t.Fatalf("user setting: off = %q", off)
	}
	writeJSON(t, filepath.Join(workspace, ".claude", "settings.local.json"), `{"idleCompaction":true}`)
	if off := offReason(config, workspace, env); off != "" {
		t.Fatalf("local should win over user: off = %q", off)
	}
	writeJSON(t, filepath.Join(managed, "managed-settings.json"), `{"idleCompaction":true}`)
	writeJSON(t, filepath.Join(managed, "managed-settings.d", "20-team.json"), `{"autoCompactEnabled":false}`)
	writeJSON(t, filepath.Join(managed, "managed-settings.d", ".hidden.json"), `{"autoCompactEnabled":true}`)
	if off := offReason(config, workspace, env); off != "autoCompactEnabled setting" {
		t.Fatalf("managed drop-in: off = %q", off)
	}
}

func TestClaudeSettingsSkipAValueOfTheWrongType(t *testing.T) {
	config, workspace, _, env := settingsHarness(t)
	writeJSON(t, filepath.Join(config, "settings.json"), `{"idleCompaction":false}`)
	writeJSON(t, filepath.Join(workspace, ".claude", "settings.json"), `{"idleCompaction":"true","env":{"DISABLE_AUTO_COMPACT":1}}`)
	if off := offReason(config, workspace, env); off != "DISABLE_AUTO_COMPACT" {
		t.Fatalf("off = %q, want the project env kept and its bad flag skipped", off)
	}
}

func TestClaudeSettingsReadTheGlobalConfigToggle(t *testing.T) {
	config, workspace, _, env := settingsHarness(t)
	writeJSON(t, filepath.Join(config, ".claude.json"), `{"autoCompactEnabled":false}`)
	if off := offReason(config, workspace, env); off != "autoCompactEnabled setting" {
		t.Fatalf("global config: off = %q", off)
	}
	// A settings file wins over the global config.
	writeJSON(t, filepath.Join(config, "settings.json"), `{"autoCompactEnabled":true}`)
	if off := offReason(config, workspace, env); off != "" {
		t.Fatalf("settings over global config: off = %q", off)
	}
}

func TestClaudeSettingsTreatTheHomeProjectAsTheUserFile(t *testing.T) {
	home, _, _, env := settingsHarness(t)
	config := filepath.Join(home, ".claude")
	writeJSON(t, filepath.Join(config, "settings.json"), `{"idleCompaction":false}`)
	writeJSON(t, filepath.Join(home, ".claude", "settings.local.json"), `{}`)
	// Run from home, .claude/settings.json is the user file, read once.
	if off := offReason(config, home, env); off != "idleCompaction setting" {
		t.Fatalf("off = %q", off)
	}
}

func TestIdleCompactionEnvFollowsClaudeRules(t *testing.T) {
	for _, tc := range []struct {
		name      string
		settings  map[string]string
		launch    map[string]string
		process   map[string]string
		off       string
		manualOff bool
		minTokens int64
	}{
		{name: "defaults from the executable", minTokens: 200_000},
		{name: "process flag", process: map[string]string{"DISABLE_COMPACT": "1"}, off: "DISABLE_COMPACT", manualOff: true, minTokens: 200_000},
		{name: "launch flag", launch: map[string]string{"DISABLE_AUTO_COMPACT": " Yes "}, off: "DISABLE_AUTO_COMPACT", minTokens: 200_000},
		{name: "settings env wins", settings: map[string]string{"DISABLE_COMPACT": "0"}, launch: map[string]string{"DISABLE_COMPACT": "true"}, minTokens: 200_000},
		{name: "not truthy", launch: map[string]string{"DISABLE_COMPACT": "enabled"}, minTokens: 200_000},
		{name: "raised threshold", launch: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "300000"}, minTokens: 300_000},
		{name: "exponent", launch: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "2.5e5"}, minTokens: 250_000},
		{name: "grouped", settings: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "150_000"}, minTokens: 150_000},
		{name: "floor", launch: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "5000"}, minTokens: 100_000},
		{name: "zero is unset", launch: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "0"}, minTokens: 200_000},
		{name: "mixed separators are unset", launch: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "1,500_000"}, minTokens: 200_000},
		{name: "a suffix is unset", launch: map[string]string{"CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "150k"}, minTokens: 200_000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			settings := claudeSettings{Env: tc.settings}
			rule := settings.idleCompaction(installedRule, tc.launch, func(name string) string { return tc.process[name] })
			if rule.Off != tc.off || rule.ManualCompactionOff != tc.manualOff || rule.MinTokens != tc.minTokens {
				t.Fatalf("got %+v, want off %q manual %v min %d", rule, tc.off, tc.manualOff, tc.minTokens)
			}
			if rule.CacheTTL != time.Hour || rule.FireAt != 0.9 || rule.Lapse != time.Minute || rule.WarningUtilizationBelow != 0.7 {
				t.Fatalf("rule %+v does not carry the executable's values", rule)
			}
		})
	}
}

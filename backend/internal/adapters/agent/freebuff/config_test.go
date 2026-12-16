package freebuff

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Command preparation is also used for preflight. Only the guarded startup
// transaction may seed native preferences.
func TestLaunchNeverRewritesSharedPreferences(t *testing.T) {
	for _, input := range []string{"null", `{"freebuffModel":"deepseek/deepseek-v4-flash"}`, `{"freebuffModel":"openai/gpt-6-luna","freebuffCatalogReasoningEfforts":{"server-row":"low"}}`} {
		t.Run(input, func(t *testing.T) {
			dir := isolateConfig(t)
			path := filepath.Join(dir, "settings.json")
			if err := os.WriteFile(path, []byte(input), 0600); err != nil {
				t.Fatal(err)
			}
			p := pluginWithBinary(t)
			for _, model := range []string{"z-ai/glm-5.3-flash", "deepseek/deepseek-v4-flash"} {
				if _, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: t.TempDir(), Config: ports.AgentConfig{Model: model, Effort: "high"}}); err != nil {
					t.Fatal(err)
				}
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != input {
				t.Fatalf("AO changed shared settings: %s", data)
			}
		})
	}
}

func startupConfig(session, dir, model string) ports.LaunchConfig {
	return ports.LaunchConfig{SessionID: session, Env: map[string]string{configDirEnv: dir}, Config: ports.AgentConfig{Model: model}}
}

// AO picks the model in the running TUI only. Startup must leave the user's
// own Freebuff settings byte-for-byte unchanged, and create nothing there.
func TestBeginStartupNeverWritesNativeSettings(t *testing.T) {
	for name, input := range map[string]string{
		"missing":  "",
		"null":     "null",
		"existing": `{"freebuffModel":"deepseek/deepseek-v4-flash","freebuffModelDefaultMigration":"future-native-migration"}`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "settings.json")
			if input != "" {
				if err := os.WriteFile(path, []byte(input), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			for _, model := range []string{"", "z-ai/glm-5.3-flash"} {
				release, err := New().BeginStartup(context.Background(), startupConfig("session", dir, model))
				if err != nil {
					t.Fatal(err)
				}
				release()
			}
			got, err := os.ReadFile(path)
			if input == "" {
				if !os.IsNotExist(err) {
					t.Fatalf("startup created native settings: %q err=%v", got, err)
				}
				return
			}
			if err != nil || string(got) != input {
				t.Fatalf("startup changed native settings: %q err=%v", got, err)
			}
		})
	}
}

func TestBeginStartupDoesNotCreateConfigDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "absent")
	release, err := New().BeginStartup(context.Background(), startupConfig("session", dir, "z-ai/glm-5.3-flash"))
	if err != nil {
		t.Fatal(err)
	}
	release()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("startup created the native config directory: %v", err)
	}
}

// Nothing is shared between launches any more, so a second session must not
// wait for the first to finish its native initialization.
func TestConcurrentStartupsDoNotBlockEachOther(t *testing.T) {
	p, dir := New(), t.TempDir()
	releaseFirst, err := p.BeginStartup(context.Background(), startupConfig("first", dir, "z-ai/glm-5.3-flash"))
	if err != nil {
		t.Fatal(err)
	}
	defer releaseFirst()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	releaseSecond, err := p.BeginStartup(ctx, startupConfig("second", dir, "openai/gpt-6-luna"))
	if err != nil {
		t.Fatalf("second launch waited on the first: %v", err)
	}
	defer releaseSecond()
	if !p.ownsStartup(startupConfig("first", dir, "z-ai/glm-5.3-flash")) || !p.ownsStartup(startupConfig("second", dir, "openai/gpt-6-luna")) {
		t.Fatal("each launch must keep its own startup record")
	}
}

func TestStartupRecordIsPerSessionAndReleasedOnce(t *testing.T) {
	p, dir := New(), t.TempDir()
	cfg := startupConfig("session", dir, "z-ai/glm-5.3-flash")
	release, err := p.BeginStartup(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.BeginStartup(context.Background(), cfg); err == nil {
		t.Fatal("a session already starting was started again")
	}
	other := cfg
	other.Config.Model = "openai/gpt-6-luna"
	if p.ownsStartup(other) {
		t.Fatal("a different requested model matched the startup record")
	}
	release()
	release() // Manager cleanup may call a release more than once.
	if p.ownsStartup(cfg) {
		t.Fatal("released startup record still owned")
	}
	again, err := p.BeginStartup(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	// A stale release from the first startup must not drop the new record.
	release()
	if !p.ownsStartup(cfg) {
		t.Fatal("stale release removed a newer startup record")
	}
	again()
}

func TestBeginStartupRejectsRelativeConfigDir(t *testing.T) {
	if _, err := New().BeginStartup(context.Background(), startupConfig("session", "relative/dir", "")); err == nil {
		t.Fatal("relative FREEBUFF_CONFIG_DIR accepted")
	}
}

func TestConfigDirHonorsExplicitClearedOverride(t *testing.T) {
	base := t.TempDir()
	t.Setenv("HOME", base)
	t.Setenv("USERPROFILE", base)
	t.Setenv(configDirEnv, t.TempDir())
	if got, want := configDir(map[string]string{configDirEnv: ""}), filepath.Join(base, ".config", "manicode"); got != want {
		t.Fatalf("configDir=%q want=%q", got, want)
	}
	if got := configDir(map[string]string{configDirEnv: "relative"}); got != "" {
		t.Fatalf("relative override resolved to %q", got)
	}
}

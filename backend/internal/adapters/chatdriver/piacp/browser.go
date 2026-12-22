package piacp

import (
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// browserFileEnv names the file that hands AO's extension the session's browser
// capability. pi-acp connects no MCP servers, so the extension starts `ao mcp`
// itself and registers its browser tools. The environment alone would go stale:
// pi-acp's process outlives a launch, while every launch rotates the
// capability. The extension deletes the file as it reads it.
const browserFileEnv = "AO_PI_BROWSER_FILE"

func offerBrowserTools(cfg acpdriver.LaunchConfig, env map[string]string) error {
	capability := env["AO_BROWSER_CAPABILITY"]
	if capability == "" || cfg.DisableTools {
		return nil
	}
	dir := sessionRunDir(cfg)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "browser-access")
	if err := hookutil.AtomicWriteFile(path, []byte(capability), 0o600); err != nil {
		return err
	}
	env[browserFileEnv] = path
	return nil
}
